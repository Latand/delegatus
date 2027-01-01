import crypto from "node:crypto";
import { SOURCE_STATES, chooseSource, sourceTurnsEnginesOff } from "@/lib/memory/fixtures/source";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";

import { AgentRegistry, setAgentRegistryForTests } from "./registry";
import { beginLegacySpawnFixture } from "./registryTestFixtures";
import { executeSpawnRequest, type SpawnCommandDependencies } from "./spawnCommand";
import { clearTelegramConnection, deleteTelegramSession, readTelegramSession, saveTelegramSession, writeTelegramConnection, TELEGRAM_CONNECTOR_TOKEN_ENV, type StoredTelegramConnection } from "@/lib/telegram/sessionStore";
import { setTelegramLaunchRepairForTests, telegramOperatorAction } from "@/lib/telegram/launchReadiness";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { defaultStartHost, spawnStructuredConversation, type StructuredSpawnInput } from "@/lib/runtime/structuredSpawn";
import { enqueueStructuredMessage } from "@/lib/runtime/structuredMessageDelivery";
import { recoverDeadStructuredConversation } from "@/lib/runtime/structuredRecovery";
import { telegramMcpUrl } from "@/lib/telegram/packaging";
import { stopTelegramConnector } from "@/lib/telegram/connector";
import { asRelease, endConnectorProcess, releaseTakeover, startConnectorFromRelease } from "@/lib/telegram/fixtures/releaseConnector";
import { TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH, TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE } from "@/lib/runtime/telegramConnectorEnv";
import { recordTurnInput, telegramWithheld } from "@/lib/runtime/telegramAuthority";
import type { MessageOrigin } from "@/lib/runtime/messageOrigin";
import { deliverConversationMessage } from "@/lib/delivery";
import { handleRuntimeCommand } from "@/lib/runtime/http";
import { conversationHostPOST } from "@/app/api/conversation-host/handlers";
import { setConversationHostDependenciesForTests } from "@/app/api/conversation-host/dependencies";
import { executeOrchestratorRotation, executeOrchestratorSeatRequest, type SeatCommandDependencies } from "@/lib/orchestrator/seatCommand";
import { defaultModelFor } from "@/lib/agent/models";
import { saveRoleOverrides } from "@/lib/roles/store";
import { SUPPORTED_CODEX_VERSIONS } from "@/lib/accounts/codexVersions";
import { projectInfoFromCwd } from "@/lib/scanner/describe";
import { reboundAssembledMcpGrants } from "./mcpAllowlist";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { activateDeputy, beginDeputy, endDeputy, recordDeputyFork } from "@/lib/orchestrator/deputies";
import { projectForCwd } from "@/lib/scanner/describe";
import type { Member } from "@/lib/team/contract";
import { mintSession, MEMBER_COOKIE } from "@/lib/team/sessions";
import { resetTeamStoreForTests, TeamStore, teamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";
import { admitConversationMember } from "@/lib/team/authorship";
import { conversationWorkspacePrincipal } from "@/lib/team/workspacePrincipal";
import { damageStoredSeatRecord } from "@/lib/orchestrator/seatStoreFixture";
import { ensureOperatorSpawnCapability } from "./operatorCapability";
import { internalServiceHeaders, setCallerConversationResolverForTests } from "./operatorAuthority";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-telegram-spawn-"));
const previous = { state: process.env.LLV_STATE_DIR, config: process.env.XDG_CONFIG_HOME,
  transport: process.env.LLV_SPAWN_TRANSPORT, socket: process.env.LLV_RUNTIME_HOST_SOCKET,
  hosts: process.env.LLV_STRUCTURED_HOSTS, events: process.env.LLV_RUNTIME_EVENTS,
  ui: process.env.NEXT_PUBLIC_RUNTIME_UI, codexBinary: process.env.LLV_CODEX_BINARY };
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
process.env.XDG_CONFIG_HOME = path.join(sandbox, "config");
process.env.LLV_SPAWN_TRANSPORT = "structured";
process.env.LLV_RUNTIME_HOST_SOCKET = path.join(sandbox, "fixture.sock");
process.env.LLV_STRUCTURED_HOSTS = "1";
process.env.LLV_RUNTIME_EVENTS = "1";
process.env.NEXT_PUBLIC_RUNTIME_UI = "1";
/* The launch path asks this executable two things: its version, which selects
   the pinned protocol, and its MCP servers. */
const codexBinary = path.join(sandbox, "codex-stub");
fs.writeFileSync(codexBinary, `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'codex-cli ${SUPPORTED_CODEX_VERSIONS[0]}\\n'
else printf '[{"name":"viewer"},{"name":"telegram"}]'; fi
`);
fs.chmodSync(codexBinary, 0o755);
process.env.LLV_CODEX_BINARY = codexBinary;
afterAll(() => {
  setTelegramLaunchRepairForTests(null);
  if (previous.state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous.state;
  if (previous.config === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous.config;
  if (previous.transport === undefined) delete process.env.LLV_SPAWN_TRANSPORT; else process.env.LLV_SPAWN_TRANSPORT = previous.transport;
  if (previous.socket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET; else process.env.LLV_RUNTIME_HOST_SOCKET = previous.socket;
  if (previous.hosts === undefined) delete process.env.LLV_STRUCTURED_HOSTS; else process.env.LLV_STRUCTURED_HOSTS = previous.hosts;
  if (previous.events === undefined) delete process.env.LLV_RUNTIME_EVENTS; else process.env.LLV_RUNTIME_EVENTS = previous.events;
  if (previous.ui === undefined) delete process.env.NEXT_PUBLIC_RUNTIME_UI; else process.env.NEXT_PUBLIC_RUNTIME_UI = previous.ui;
  if (previous.codexBinary === undefined) delete process.env.LLV_CODEX_BINARY; else process.env.LLV_CODEX_BINARY = previous.codexBinary;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(sandbox, "installation-"));
});

const cwd = path.join(sandbox, "repo");
fs.mkdirSync(cwd, { recursive: true });
let registry = new AgentRegistry(path.join(sandbox, "registry.json"), undefined, undefined, { sqliteMode: "off" });
const seatProjects = new Map<string, string>();
const seatFolders = new Map<string, string>();
const seatLaunchIds = new Map<string, string>();

async function withRegistryMode(mode: "off" | "sqlite", run: (sqlitePath: string) => Promise<void>): Promise<void> {
  const previousRegistry = registry;
  const sqlitePath = path.join(sandbox, `registry-${mode}-${crypto.randomUUID()}.sqlite`);
  registry = new AgentRegistry(path.join(sandbox, `registry-${mode}-${crypto.randomUUID()}.json`),
    undefined, undefined, { sqliteMode: mode, sqliteFilename: sqlitePath });
  try { await run(sqlitePath); }
  finally { registry.close(); registry = previousRegistry; }
}

function connected(): string {
  const session = saveTelegramSession("placeholder-session-for-telegram-spawn-test");
  writeTelegramConnection({ version: 1, status: "connected", credentialRef: session.credentialRef,
    identity: null, lastHealthCheckAt: null, errorCode: null, identityIdUpgradedAt: null });
  return session.connectorToken;
}

/** Telegram was never connected on this installation, or the operator signed
    out: no credential is stored and the record names none. */
function notSetUp(): void {
  deleteTelegramSession();
  clearTelegramConnection();
}

/** A stored credential behind a record that does not read connected: what a
    failed health check, an ended session or an interrupted login leaves. */
function signedInWith(record: Pick<StoredTelegramConnection, "status" | "errorCode">): string {
  const session = readTelegramSession() ?? saveTelegramSession("placeholder-session-for-telegram-spawn-test");
  writeTelegramConnection({ version: 1, status: record.status, credentialRef: session.credentialRef,
    identity: null, lastHealthCheckAt: null, errorCode: record.errorCode, identityIdUpgradedAt: null });
  return session.connectorToken;
}

/** The health check a launch runs to bring the connection back. `restores`
    stands for the connector coming up; nothing real is started either way. */
function repairPort(restores: boolean) {
  const repair = { checks: 0 };
  setTelegramLaunchRepairForTests({
    healthCheck: async () => {
      repair.checks += 1;
      if (restores) signedInWith({ status: "connected", errorCode: null });
    },
    waitMs: 2_000,
    cooldownMs: 0,
  });
  return repair;
}

function rewriteSqliteRow(sqlitePath: string, collection: "receipts" | "conversations", key: string,
  rewrite: (row: Record<string, unknown>) => void): void {
  const db = new Database(sqlitePath, { strict: true });
  try {
    const stored = db.query<{ value_json: string }, [string, string]>(
      "SELECT value_json FROM registry_rows WHERE collection = ? AND row_key = ?",
    ).get(collection, key);
    if (!stored) throw new Error(`missing ${collection} row`);
    const row = JSON.parse(stored.value_json) as Record<string, unknown>;
    rewrite(row);
    db.query<unknown, [string, string, string]>(
      "UPDATE registry_rows SET value_json = ? WHERE collection = ? AND row_key = ?",
    ).run(JSON.stringify(row), collection, key);
  } finally { db.close(); }
}

/** A project folder of its own and the key the product derives from it: a seat
    request is refused for a name that identifies no project. */
function projectFolder(): { folder: string; project: string } {
  const folder = path.join(sandbox, `project-${crypto.randomUUID()}`);
  fs.mkdirSync(folder);
  const info = projectInfoFromCwd(folder);
  if (!info) throw new Error("project folder has no identity");
  return { folder, project: info.project };
}

function seedSeat(granted = true): string {
  const { folder, project } = projectFolder();
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd: folder,
    role: "orchestrator", origin: { kind: "operator" },
    launchProfile: { mcpServers: granted ? ["viewer", "telegram"] : ["viewer"] } });
  if (begun.kind !== "created") throw new Error("seat reservation failed");
  const sid = crypto.randomUUID();
  const artifactPath = path.join(sandbox, `${sid}.jsonl`);
  fs.writeFileSync(artifactPath, "{}\n");
  const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "claude", sessionId: sid },
    artifactPath, cwd: folder, accountId: "seat-account", status: "idle", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error("seat settlement failed");
  const intent = `telegram-seat-intent-${crypto.randomUUID()}`;
  if (beginOrchestratorSeatIntent({ project, mandate: "Own Telegram test board", clientRequestId: intent,
    mode: "existing", conversationId: settled.conversation.id }).kind !== "begun") throw new Error("seat intent failed");
  if (completeOrchestratorSeatIntent({ project, clientRequestId: intent,
    conversationId: settled.conversation.id, path: artifactPath }).kind !== "activated") throw new Error("seat designation failed");
  seatProjects.set(settled.conversation.id, project);
  seatFolders.set(settled.conversation.id, folder);
  seatLaunchIds.set(settled.conversation.id, begun.receipt.launchId);
  return settled.conversation.id;
}

function rotateSeat(seatId: string): void {
  const project = seatProjects.get(seatId);
  if (!project) throw new Error("seat project missing");
  const intent = `telegram-rotation-${crypto.randomUUID()}`;
  const successor = `conversation_${crypto.randomUUID()}`;
  if (beginOrchestratorSeatIntent({ project, mandate: "Replace Telegram test seat", clientRequestId: intent,
    mode: "existing", conversationId: successor }).kind !== "begun") throw new Error("rotation intent failed");
  if (completeOrchestratorSeatIntent({ project, clientRequestId: intent,
    conversationId: successor, path: null }).kind !== "activated") throw new Error("seat rotation failed");
}

function dependencies(engine: "claude" | "codex", overrides: Partial<SpawnCommandDependencies> = {}): SpawnCommandDependencies {
  const account = launchAccount(engine);
  return {
    registry: () => registry,
    assertStructuredRuntime: () => {},
    resolveHealthySpawnAccount: async () => account,
    resolveSpawnAccount: () => account,
    resolvePinnedSpawnAdmission: async () => ({ kind: "admissible", basis: "current", stale: false, retryAt: null }),
    runtimeHostClient: () => ({} as RuntimeHostClient),
    defer: () => {},
    storeImages: () => [],
    spawnStructuredConversation: async () => { throw new Error("deferred launch is outside admission test"); },
    ...overrides,
  };
}

function launchAccount(engine: "claude" | "codex") {
  return { engine, accountId: `${engine}-test`, kind: "managed" as const,
    home: path.join(sandbox, engine), transcriptRoot: path.join(sandbox, engine, "sessions"),
    env: { NODE_ENV: "test" as const, [TELEGRAM_CONNECTOR_TOKEN_ENV]: "untrusted-inherited-token" } };
}

async function launch(engine: "claude" | "codex", seatId: string | null, mcpServers?: string[],
  overrides: Partial<SpawnCommandDependencies> = {}, clientAttemptId = `telegram_${crypto.randomUUID()}`, role?: string,
  headers: Record<string, string> = {}) {
  const request = new NextRequest("http://127.0.0.1/api/spawn", { method: "POST",
    headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "sec-fetch-site": "same-origin", "content-type": "application/json", ...headers },
    body: JSON.stringify({ clientAttemptId, title: "Seat child Telegram grant", engine, cwd, prompt: "inspect",
      ...(role ? { role, model: "gpt-6.1-sol", serviceTier: "default" } : {}),
      ...(seatId ? { parentConversationId: seatId } : {}), ...(mcpServers ? { mcpServers } : {}) }) });
  const response = await executeSpawnRequest(request, dependencies(engine, overrides));
  return { response, receipt: registry.spawnReceiptForClientAttempt(clientAttemptId) };
}

test("Codex admission omits skills for delegated and role launches while operator roots inherit", async () => withRegistryMode("off", async () => {
  notSetUp();
  const parent = seedSeat();
  for (const [kind, seat, role] of [
    ["operator", null, undefined], ["child", parent, undefined], ["role", null, "builder"],
  ] as const) {
    const { response, receipt } = await launch("codex", seat, undefined, {}, `skills_admission_${kind}`, role);
    expect(response.status).toBe(202);
    expect(receipt?.launchProfile.omitSkillsInstructions === true).toBe(kind !== "operator");
  }
}));

async function agentLaunch(engine: "claude" | "codex", seatId: string, overrides: Partial<SpawnCommandDependencies> = {}) {
  const launchId = seatLaunchIds.get(seatId);
  if (!launchId) throw new Error("seat launch missing");
  const capability = registry.rotateSpawnCapabilityForReceipt(launchId);
  return await launchWithAgentCapability(engine, capability, overrides);
}

async function launchWithAgentCapability(engine: "claude" | "codex", capability: string, overrides: Partial<SpawnCommandDependencies> = {}, requested: { mcpServers?: string[] } = { mcpServers: ["telegram"] }) {
  const clientAttemptId = `telegram_agent_${crypto.randomUUID()}`;
  const request = new NextRequest("http://127.0.0.1/api/spawn", { method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json", "x-llv-spawn-capability": capability },
    body: JSON.stringify({ clientAttemptId, title: "Seat child Telegram grant", engine, model: defaultModelFor(engine), cwd, role: "builder",
      ["prompt"]: "inspect", ...requested }) });
  const response = await executeSpawnRequest(request, dependencies(engine, overrides));
  return { response, receipt: registry.spawnReceiptForClientAttempt(clientAttemptId) };
}

function seatLaunchDependencies(engine: "claude" | "codex", probe: ReturnType<typeof deferredLaunch>,
  headers: Record<string, string> = {}): SeatCommandDependencies {
  return {
    spawn: async (body, _autonomous, admission) => {
      const request = new NextRequest("http://127.0.0.1/api/spawn", { method: "POST",
        headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "sec-fetch-site": "same-origin", "content-type": "application/json", ...headers },
        body: JSON.stringify(body) });
      const response = await executeSpawnRequest(request, dependencies(engine, { ...probe.overrides,
        workspacePrincipal: admission?.workspace ?? null, seatRulesInFile: admission?.seatRulesInFile }));
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    },
    deliver: async () => ({ ok: true }),
    conversationTarget: () => null,
    summarizeHandoffs: async () => ({ kind: "fallback", reason: "unavailable" }),
    launchSettlement: () => ({ kind: "unknown" }),
    stampRegistryIdentity: () => {},
    runtimeIdentity: () => ({ engine: null, model: null }),
    resolvedConversation: () => null,
    engineReadiness: () => "connected",
    now: () => new Date().toISOString(),
  };
}

test("only the installation owner or its granting seat can attach Telegram on a team install", async () => {
  const originalState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(sandbox, "team-state");
  resetTeamStoreForTests();
  try {
    await withRegistryMode("sqlite", async (sqlitePath) => {
      setCallerConversationResolverForTests(digest => registry.conversationIdForSpawnCapabilityDigest(digest));
      const token = connected();
      const store = teamStore();
      const at = "2026-01-01T00:00:00.000Z";
      const person = (id: string, role: Member["role"]): Member => {
        const member: Member = { id, name: id, role, status: "active", color: "teal", telegram: null, createdAt: at, createdBy: "claim", revokedAt: null };
        store.insertMember(member);
        return member;
      };
      const owner = person("m_owner", "owner");
      const teammate = person("m_teammate", "member");
      const { workspace } = createWorkspace(store, owner, { id: `w_${"e".repeat(32)}`, name: "Project", projects: [projectForCwd(cwd)!] });
      store.putWorkspaceMember(workspace.id, teammate.id, "member", owner.id, at);
      const headersFor = (member: Member) => ({
        cookie: `${MEMBER_COOKIE}=${mintSession(store, member.id, "telegram", { surface: "desktop", browser: "chrome" }).value}`,
      });
      const teammateHeaders = headersFor(teammate);
      const ownerHeaders = headersFor(owner);
      const seatId = seedSeat();
      const teammateProbe = deferredLaunch("claude", null);
      const attempt = "team-root-implicit";
      const root = await launch("claude", null, undefined, teammateProbe.overrides, attempt, undefined, teammateHeaders);
      expect(root.response.status).toBe(202);
      expect(root.receipt?.launchProfile).toMatchObject({ workspace: { memberId: teammate.id }, mcpServers: ["viewer"] });
      // Pending records from earlier versions must be narrowed before recovery.
      rewriteSqliteRow(sqlitePath, "receipts", root.receipt!.launchId, row => {
        (row.launchProfile as Record<string, unknown>).mcpServers = ["viewer", "telegram"];
      });
      expect(registry.spawnReceiptForClientAttempt(attempt)?.launchProfile.mcpServers).toEqual(["viewer"]);
      await Promise.all(teammateProbe.work.map(work => work()));
      expect(teammateProbe.evidence).toMatchObject({ reachedEngine: true, tokenPresent: false, telegramDefinition: undefined });
      for (const [parent, key] of [[null, "root"], [seatId, "seat"]] as const) {
        const denied = await launch("claude", parent, ["telegram"], {}, `team-explicit-${key}`, undefined, teammateHeaders);
        expect(denied.response.status).toBe(400);
        expect(await denied.response.json()).toMatchObject({ error: "telegram MCP requires the installation owner's grant" });
        expect(denied.receipt).toBeNull();
      }
      const memberSeatProbe = deferredLaunch("claude", null);
      const memberSeat = await executeOrchestratorSeatRequest({
        project: projectForCwd(cwd), clientRequestId: "team-seat-launch", mandate: "Inspect the project",
        engine: "claude", model: defaultModelFor("claude"), cwd,
      }, seatLaunchDependencies("claude", memberSeatProbe, {
        ...internalServiceHeaders("orchestrator"), "x-llv-spawn-capability": ensureOperatorSpawnCapability(),
      }), null, { workspaceMemberId: teammate.id });
      expect(memberSeat.status).toBe(202);
      expect(registry.spawnReceiptForClientAttempt("team-seat-launch")?.launchProfile)
        .toMatchObject({ workspace: { memberId: teammate.id }, mcpServers: ["viewer"] });
      await Promise.all(memberSeatProbe.work.map(work => work()));
      expect(memberSeatProbe.evidence).toMatchObject({ reachedEngine: true, tokenPresent: false, telegramDefinition: undefined });
      const worker = seedWorker();
      const workerReceipt = Object.values(registry.readOnlySnapshot().receipts).find(row => row.conversationId === worker)!;
      const capability = registry.rotateSpawnCapabilityForReceipt(workerReceipt.launchId);
      const delegate = await launchWithAgentCapability("claude", capability);
      expect(delegate.response.status).toBe(400);
      expect(await delegate.response.json()).toMatchObject({ error: "telegram MCP requires an operator-owned orchestrator seat parent" });
      expect(delegate.receipt).toBeNull();
      const delayed = deferredLaunch("claude", token);
      const ownerRoot = await launch("claude", null, ["telegram"], delayed.overrides, "owner-explicit-root", undefined, ownerHeaders);
      expect(ownerRoot.response.status).toBe(202);
      expect(ownerRoot.receipt?.launchProfile.mcpServers).toEqual(["viewer", "telegram"]);
      const ownerProbe = deferredLaunch("claude", token);
      const explicit = await launch("claude", seatId, ["telegram"], ownerProbe.overrides, "owner-explicit-seat", undefined, ownerHeaders);
      expect(explicit.response.status).toBe(202);
      expect(explicit.receipt).toMatchObject({ telegramSeatGrant: true, launchProfile: { mcpServers: ["viewer", "telegram"] } });
      await Promise.all(ownerProbe.work.map(work => work()));
      expect(ownerProbe.evidence).toMatchObject({ reachedEngine: true, tokenPresent: true, tokenMatches: true });
      expect(ownerProbe.evidence.telegramDefinition).toBeTruthy();
      store.updateMember({ ...owner, status: "revoked", revokedAt: at });
      await Promise.all(delayed.work.map(work => work()));
      expect(delayed.evidence.reachedEngine).toBe(false);
      expect(registry.spawnReceiptForClientAttempt("owner-explicit-root")?.state).toBe("failed");
    });
  } finally {
    setCallerConversationResolverForTests(null);
    resetTeamStoreForTests();
    process.env.LLV_STATE_DIR = originalState;
  }
}, 30_000);

function endedDeputyCapability(seatId: string): string {
  const project = seatProjects.get(seatId);
  if (!project) throw new Error("seat project missing");
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, role: "builder",
    origin: { kind: "operator" }, launchProfile: { mcpServers: ["viewer"] } });
  if (begun.kind !== "created") throw new Error("deputy reservation failed");
  const sid = crypto.randomUUID();
  const artifactPath = path.join(sandbox, `${sid}.jsonl`);
  fs.writeFileSync(artifactPath, "{}\n");
  if (registry.settleSpawn(begun.receipt.launchId, { key: { engine: "claude", sessionId: sid },
    artifactPath, cwd, accountId: "deputy-account", status: "idle", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null }).kind !== "settled") throw new Error("deputy settlement failed");
  const seat = orchestratorSeatFor(project).active;
  if (!seat) throw new Error("active seat missing");
  const started = beginDeputy({ project, seatConversationId: seatId, seatEpoch: seat.seatEpoch,
    seatPath: seat.path, clientRequestId: `deputy_${crypto.randomUUID()}`,
    ask: { text: "Inspect", images: 0, sender: null } });
  if (started.kind !== "begun") throw new Error("deputy intent failed");
  recordDeputyFork(started.deputy.askId, { deputyConversationId: begun.receipt.conversationId,
    artifactPath, forkRecordCount: 0 });
  activateDeputy(started.deputy.askId);
  endDeputy(started.deputy.askId, { outcome: "done" });
  return registry.rotateSpawnCapabilityForReceipt(begun.receipt.launchId);
}

type LaunchEvidence = { tokenPresent: boolean; tokenMatches: boolean; telegramDefinition: unknown; reachedEngine: boolean;
  /** What the engine was told about this run, beyond the conversation itself. */
  runNotice: string | null };

/** Only the external engine protocol is synthetic; admission, deferral,
    structured startup, and both host configuration builders stay real. */
function deferredLaunch(engine: "claude" | "codex", token: string | null, codexServers?: Record<string, unknown>, beforeClaudeAuth?: () => void,
  /** Let a resumed Codex thread go on to its first turn instead of stopping at resume. */
  codexResumes = false) {
  const work: Array<() => Promise<void>> = [];
  const evidence: LaunchEvidence = { tokenPresent: false, tokenMatches: false, telegramDefinition: null, reachedEngine: false, runNotice: null };
  const client = {
    command: async () => ({}),
    transitionOperation: async () => ({}),
  } as unknown as RuntimeHostClient;
  const startHost = (hostInput: StructuredSpawnInput, capability: string) => defaultStartHost(hostInput, capability, {
        claude: {
          readAuthStatus: () => {
            beforeClaudeAuth?.();
            return { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" };
          },
          spawnProcess: (_binary, args, options) => {
            evidence.reachedEngine = true;
            evidence.tokenPresent = Boolean(options.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV]);
            evidence.tokenMatches = token !== null && options.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV] === token;
            const noticeAt = args.indexOf("--append-system-prompt");
            evidence.runNotice = noticeAt >= 0 ? args[noticeAt + 1] ?? null : null;
            const configPath = args[args.indexOf("--mcp-config") + 1];
            evidence.telegramDefinition = configPath
              ? (JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers.telegram
              : null;
            throw new Error("synthetic Claude protocol stopped after launch capture");
          },
        },
        codex: {
          readProtocolVersion: () => "0.162.1",
          spawnProcess: (_binary, _args, options) => {
            evidence.reachedEngine = true;
            evidence.tokenPresent = Boolean(options.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV]);
            evidence.tokenMatches = token !== null && options.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV] === token;
            return new CodexProtocolCapture((definition, notice) => {
              evidence.telegramDefinition = definition;
              evidence.runNotice = notice;
            }, (notice) => { evidence.runNotice = notice; }, codexServers, codexResumes) as never;
          },
        },
      });
  const overrides: Partial<SpawnCommandDependencies> = {
    defer: (task) => { work.push(task); },
    runtimeHostClient: () => client,
    spawnStructuredConversation: (input) => spawnStructuredConversation(input, { startHost }),
  };
  return { work, evidence, overrides, startHost, client };
}

class CodexProtocolCapture extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42424242;
  private pending = "";

  constructor(
    private readonly capture: (definition: unknown, notice: string | null) => void,
    private readonly notice: (notice: string | null) => void,
    private readonly configuredServers: Record<string, unknown> = { viewer: { command: "viewer-mcp" } },
    private readonly resumes = false,
  ) {
    super();
    this.stdin.on("data", (chunk) => {
      this.pending += String(chunk);
      for (let newline = this.pending.indexOf("\n"); newline >= 0; newline = this.pending.indexOf("\n")) {
        const message = JSON.parse(this.pending.slice(0, newline)) as { id?: number; method?: string; params?: Record<string, unknown> };
        this.pending = this.pending.slice(newline + 1);
        if (typeof message.id !== "number") continue;
        const stop = () => this.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "synthetic Codex protocol stopped after launch capture" } }) + "\n");
        if (message.method === "thread/start" || message.method === "thread/resume") {
          this.capture(
            (message.params?.config as { mcp_servers?: Record<string, unknown> })?.mcp_servers?.telegram,
            typeof message.params?.developerInstructions === "string" ? message.params.developerInstructions : null,
          );
          /* A resumed thread goes on to its first turn, so what the host adds
             to its history on the way there is captured too. */
          if (message.method === "thread/resume" && this.resumes) {
            this.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { thread: { id: message.params?.threadId, path: null, turns: [] } } }) + "\n");
            continue;
          }
          stop();
          continue;
        }
        if (message.method === "thread/inject_items") {
          for (const item of (message.params?.items ?? []) as Array<{ role?: string; content?: Array<{ text?: string }> }>) {
            if (item.role === "developer") this.notice(item.content?.[0]?.text ?? null);
          }
        }
        if (message.method === "turn/start") { stop(); continue; }
        const result = message.method === "initialize" ? { userAgent: "codex_cli_rs/0.162.1 (Linux)" }
          : message.method === "account/read" ? { account: { type: "chatgpt", planType: "pro" } }
          : message.method === "model/list" ? { data: [] }
          : message.method === "mcpServerStatus/list" ? { data: [{ name: "viewer", tools: { stage_report: {} } }], nextCursor: null }
          : message.method === "config/read" ? { config: { mcp_servers: this.configuredServers } }
          : {};
        this.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
      }
    });
  }

  kill(): boolean {
    queueMicrotask(() => this.emit("close", 0, "SIGTERM"));
    return true;
  }
}

for (const mode of ["off", "sqlite"] as const) test(`the ${mode} production launch builder keeps seat-child Telegram grants`, async () => withRegistryMode(mode, async () => {
  connected();
  const seatId = seedSeat();
  for (const engine of ["claude", "codex"] as const) {
    const { response, receipt } = await launch(engine, seatId, ["telegram"]);
    expect(response.status).toBe(202);
    expect(receipt?.launchProfile.mcpServers).toEqual(["viewer", "telegram"]);
    expect(receipt?.telegramSeatGrant).toBe(true);
    if (engine === "codex") expect(receipt?.launchProfile.omitSkillsInstructions).toBe(true);
    const sid = crypto.randomUUID();
    const artifactPath = path.join(sandbox, `${sid}.jsonl`);
    fs.writeFileSync(artifactPath, "{}\n");
    const settled = registry.settleSpawn(receipt!.launchId, { key: { engine, sessionId: sid },
      artifactPath, cwd, accountId: `${engine}-test`, status: "idle", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null });
    expect(settled.kind).toBe("settled");
    expect(registry.conversation(receipt!.conversationId)?.generations.at(-1)?.launchProfile.mcpServers)
      .toEqual(["viewer", "telegram"]);
    const storedProfile = registry.conversation(receipt!.conversationId)?.generations.at(-1)?.launchProfile;
    const resumed = beginLegacySpawnFixture(registry, { engine, cwd, transport: "structured",
      accountId: `${engine}-test`, conversationId: receipt!.conversationId,
      purpose: "resume-successor",
      origin: { kind: "successor" }, expectedArtifactPath: artifactPath, launchProfile: storedProfile });
    expect(resumed.kind).toBe("created");
    if (resumed.kind !== "created") throw new Error("resume reservation was unavailable");
    expect(resumed.receipt.launchProfile.mcpServers).toEqual(["viewer", "telegram"]);
    expect(resumed.receipt.telegramSeatGrant).toBe(true);
    expect(resumed.receipt.parentConversationId).toBe(seatId as `conversation_${string}`);
    const probe = deferredLaunch(engine, connected());
    await expect(probe.startHost({ engine,
      receipt: resumed.receipt,
      spec: { command: engine, cwd, windowName: "resume", engine, transcript: artifactPath,
        launchProfile: resumed.receipt.launchProfile },
      account: launchAccount(engine), prompt: "", registry, client: probe.client,
    }, "test-capability")).rejects.toThrow();
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenMatches).toBe(true);
    expect(probe.evidence.telegramDefinition, `resumed ${engine} missing Telegram definition`).toBeTruthy();
  }
}));

for (const mode of ["off", "sqlite"] as const) test(`the ${mode} production builder keeps an ungranted child on Viewer alone`, async () => withRegistryMode(mode, async () => {
  const seatId = seedSeat();
  const { response, receipt } = await launch("claude", seatId);
  expect(response.status).toBe(202);
  expect(receipt?.launchProfile.mcpServers).toEqual(["viewer"]);
}));

for (const mode of ["off", "sqlite"] as const) test(`the ${mode} disconnected operator root launches without Telegram`,
  async () => withRegistryMode(mode, async () => {
    notSetUp();
    for (const engine of ["claude", "codex"] as const) {
      const probe = deferredLaunch(engine, null);
      const { response, receipt } = await launch(engine, null, undefined, probe.overrides);
      expect(response.status).toBe(202);
      expect(receipt?.launchProfile.mcpServers).toEqual(["viewer"]);
      if (engine === "codex") expect(receipt?.launchProfile.omitSkillsInstructions).toBeUndefined();
      await Promise.all(probe.work.map(work => work()));
      expect(probe.evidence.reachedEngine).toBe(true);
      expect(probe.evidence.tokenPresent).toBe(false);
      expect(probe.evidence.telegramDefinition).toBeFalsy();
    }
  }));

test("SQLite refuses a child that forges both receipt and conversation Telegram claims", async () => withRegistryMode("sqlite", async (sqlitePath) => {
  connected();
  const seatId = seedSeat();
  const { response, receipt } = await launch("claude", seatId);
  expect(response.status).toBe(202);
  const sid = crypto.randomUUID();
  const artifactPath = path.join(sandbox, `${sid}.jsonl`);
  fs.writeFileSync(artifactPath, "{}\n");
  expect(registry.settleSpawn(receipt!.launchId, { key: { engine: "claude", sessionId: sid },
    artifactPath, cwd, accountId: "claude-test", status: "idle", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null }).kind).toBe("settled");
  rewriteSqliteRow(sqlitePath, "receipts", receipt!.launchId, row => {
    (row.launchProfile as { mcpServers: string[] }).mcpServers = ["viewer", "telegram"];
    row.telegramSeatGrant = true;
  });
  rewriteSqliteRow(sqlitePath, "conversations", receipt!.conversationId, row => {
    (row.generations as { launchProfile: { mcpServers: string[] } }[]).at(-1)!.launchProfile.mcpServers = ["viewer", "telegram"];
  });
  expect(registry.spawnReceiptForClientAttempt(receipt!.clientAttemptId!)?.launchProfile.mcpServers).toEqual(["viewer"]);
  expect(registry.conversation(receipt!.conversationId)?.generations.at(-1)?.launchProfile.mcpServers).toEqual(["viewer"]);
}));

for (const revoked of ["parent seat", "parent lineage", "admitting receipt"] as const) test(`SQLite invalidates a warm child grant when its ${revoked} changes`,
  async () => withRegistryMode("sqlite", async (sqlitePath) => {
    connected();
    const seatId = seedSeat();
    const { response, receipt } = await launch("claude", seatId, ["telegram"]);
    expect(response.status).toBe(202);
    const sid = crypto.randomUUID();
    const artifactPath = path.join(sandbox, `${sid}.jsonl`);
    fs.writeFileSync(artifactPath, "{}\n");
    expect(registry.settleSpawn(receipt!.launchId, { key: { engine: "claude", sessionId: sid },
      artifactPath, cwd, accountId: "claude-test", status: "idle", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null }).kind).toBe("settled");
    expect(registry.conversation(receipt!.conversationId)?.generations.at(-1)?.launchProfile.mcpServers)
      .toEqual(["viewer", "telegram"]);
    expect(registry.spawnReceiptForClientAttempt(receipt!.clientAttemptId!)?.launchProfile.mcpServers)
      .toEqual(["viewer", "telegram"]);
    if (revoked === "parent seat") {
      rewriteSqliteRow(sqlitePath, "conversations", seatId, row => {
        (row.generations as { launchProfile: { mcpServers: string[] } }[]).at(-1)!.launchProfile.mcpServers = ["viewer"];
      });
    } else if (revoked === "parent lineage") {
      const edge = { ...registry.readOnlySnapshot().lineageEdges[receipt!.conversationId]!,
        childConversationId: seatId as `conversation_${string}`, parentConversationId: receipt!.conversationId,
        evidence: { launchId: null, clientAttemptId: null } };
      const db = new Database(sqlitePath, { strict: true });
      try {
        db.query<unknown, [string, string, string, string]>(
          "INSERT INTO registry_rows(collection,row_key,value_json,row_order) SELECT ?,?,?,COALESCE(MAX(row_order)+1,0) FROM registry_rows WHERE collection=?",
        ).run("lineageEdges", seatId, JSON.stringify(edge), "lineageEdges");
      } finally { db.close(); }
    } else {
      rewriteSqliteRow(sqlitePath, "receipts", receipt!.launchId, row => { row.telegramSeatGrant = false; });
    }
    expect(registry.conversation(receipt!.conversationId)?.generations.at(-1)?.launchProfile.mcpServers)
      .toEqual(["viewer"]);
    expect(registry.spawnReceiptForClientAttempt(receipt!.clientAttemptId!)?.launchProfile.mcpServers)
      .toEqual(["viewer"]);
  }));

test("a child read before a contradictory seat cannot retain its Telegram grant", async () => withRegistryMode("sqlite", async () => {
  connected();
  const seatId = seedSeat();
  const { response, receipt } = await launch("claude", seatId, ["telegram"]);
  expect(response.status).toBe(202);
  const sid = crypto.randomUUID();
  const artifactPath = path.join(sandbox, `${sid}.jsonl`);
  fs.writeFileSync(artifactPath, "{}\n");
  expect(registry.settleSpawn(receipt!.launchId, { key: { engine: "claude", sessionId: sid },
    artifactPath, cwd, accountId: "claude-test", status: "idle", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null }).kind).toBe("settled");
  // SQLite's shared read-only view merges archived rows through Proxy.
  // structuredClone rejects those collections with DataCloneError. The writer
  // snapshot detaches rows on access so this contradiction stays local.
  const file = registry.snapshot();
  const childId = receipt!.conversationId;
  expect(file.conversations[childId]?.generations.at(-1)?.launchProfile.mcpServers).toContain("telegram");
  file.conversations = { [childId]: file.conversations[childId]!, [seatId]: file.conversations[seatId]! };
  file.lineageEdges[seatId] = { ...file.lineageEdges[childId]!,
    childConversationId: seatId as `conversation_${string}`, parentConversationId: childId };
  reboundAssembledMcpGrants(file);
  expect(file.conversations[seatId]?.generations.at(-1)?.launchProfile.mcpServers).toEqual(["viewer"]);
  expect(file.conversations[childId]?.generations.at(-1)?.launchProfile.mcpServers).toEqual(["viewer"]);
  expect(registry.readOnlySnapshot().conversations[childId]?.generations.at(-1)?.launchProfile.mcpServers).toContain("telegram");
}));

for (const engine of ["claude", "codex"] as const) test(`where Telegram is not set up, a ${engine} child that asks for it starts without the grant`, async () => {
  /* The seat's grant was recorded while Telegram was connected; the operator
     has signed out since. */
  connected();
  const seatId = seedSeat();
  notSetUp();
  const repair = repairPort(true);
  const probe = deferredLaunch(engine, null);
  const { response, receipt } = await launch(engine, seatId, ["telegram"], probe.overrides);
  expect(response.status).toBe(202);
  expect(receipt?.launchProfile.mcpServers).toEqual(["viewer"]);
  expect(receipt?.telegramSeatGrant).not.toBe(true);
  await Promise.all(probe.work.map((work) => work()));
  expect(probe.evidence.reachedEngine).toBe(true);
  expect(probe.evidence.tokenPresent).toBe(false);
  expect(probe.evidence.telegramDefinition).toBeFalsy();
  /* Nothing is repaired and nobody is asked for anything. */
  expect(repair.checks).toBe(0);
  expect(telegramOperatorAction()).toBeNull();
  connected();
});

test("a request left out where Telegram is not set up replays its receipt after Telegram is connected", async () => withRegistryMode("sqlite", async () => {
  connected();
  const seatId = seedSeat();
  notSetUp();
  const attempt = `left_out_replay_${crypto.randomUUID()}`;
  const first = await launch("claude", seatId, ["telegram"], {}, attempt);
  expect(first.response.status).toBe(202);
  expect(first.receipt?.launchProfile.mcpServers).toEqual(["viewer"]);
  connected();
  const replay = await launch("claude", seatId, ["telegram"], {}, attempt);
  expect(replay.response.status).not.toBe(400);
  expect(replay.response.status).not.toBe(409);
  expect(replay.receipt?.launchId).toBe(first.receipt?.launchId);
  expect(replay.receipt?.launchProfile.mcpServers).toEqual(["viewer"]);
}));

/** An ordinary agent: no seat, no grant, a parent like any other. */
function seedWorker(): string {
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, role: "builder",
    origin: { kind: "operator" }, launchProfile: { mcpServers: ["viewer"] } });
  if (begun.kind !== "created") throw new Error("worker reservation failed");
  const sid = crypto.randomUUID();
  const artifactPath = path.join(sandbox, `${sid}.jsonl`);
  fs.writeFileSync(artifactPath, "{}\n");
  const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "claude", sessionId: sid },
    artifactPath, cwd, accountId: "worker-account", status: "idle", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error("worker settlement failed");
  return settled.conversation.id;
}

type TelegramAsker = { name: string; engine: "claude" | "codex" | "copilot"; parent: () => string; refusal: string };
const UNGRANTED_ASKERS: TelegramAsker[] = [
  { name: "a child of a seat that holds no grant", engine: "claude", parent: () => seedSeat(false),
    refusal: "telegram MCP requires an operator-owned orchestrator seat parent" },
  { name: "an ordinary delegated agent", engine: "claude", parent: () => seedWorker(),
    refusal: "telegram MCP requires an operator-owned orchestrator seat parent" },
  { name: "a Copilot agent", engine: "copilot", parent: () => seedSeat(false),
    refusal: "telegram MCP is unsupported by the Copilot engine" },
];

for (const asker of UNGRANTED_ASKERS) test(`where Telegram is not set up, ${asker.name} that asks for it is admitted without it`,
  async () => withRegistryMode("sqlite", async () => {
    notSetUp();
    /* Admission only asks that a Copilot CLI is named; none is started here. */
    process.env.LLV_COPILOT_BIN = codexBinary;
    const parent = asker.parent();
    const attempt = `not_set_up_${crypto.randomUUID()}`;
    const first = await launch(asker.engine as "claude", parent, ["telegram"], {}, attempt);
    expect(first.response.status).toBe(202);
    expect(first.receipt?.launchProfile.mcpServers).toEqual(["viewer"]);
    expect(first.receipt?.telegramSeatGrant).not.toBe(true);
    /* The same request sent again after the operator connects Telegram is the
       same launch: its receipt, and still nothing granted. */
    connected();
    const replay = await launch(asker.engine as "claude", parent, ["telegram"], {}, attempt);
    expect(replay.response.status).not.toBe(400);
    expect(replay.response.status).not.toBe(409);
    expect(replay.receipt?.launchId).toBe(first.receipt?.launchId);
    expect(replay.receipt?.launchProfile.mcpServers).toEqual(["viewer"]);
    /* Where Telegram is set up, a new request from the same caller is refused
       as before. */
    const refused = await launch(asker.engine as "claude", parent, ["telegram"]);
    expect(refused.response.status).toBe(400);
    expect(await refused.response.json()).toMatchObject({ error: asker.refusal });
    expect(refused.receipt).toBeNull();
    delete process.env.LLV_COPILOT_BIN;
  }));

test("where Telegram is not set up, the child of an ungranted seat reaches its host with no token and no server", async () => {
  notSetUp();
  const seatId = seedSeat(false);
  const repair = repairPort(true);
  const probe = deferredLaunch("claude", null);
  const { response, receipt } = await launch("claude", seatId, ["telegram"], probe.overrides);
  expect(response.status).toBe(202);
  expect(receipt?.launchProfile.mcpServers).toEqual(["viewer"]);
  await Promise.all(probe.work.map((work) => work()));
  expect(probe.evidence.reachedEngine).toBe(true);
  expect(probe.evidence.tokenPresent).toBe(false);
  expect(probe.evidence.telegramDefinition).toBeFalsy();
  expect(repair.checks).toBe(0);
  connected();
});

test("an ungranted seat cannot grant Telegram to a child", async () => {
  connected();
  const seatId = seedSeat(false);
  const { response, receipt } = await launch("claude", seatId, ["telegram"]);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: "telegram MCP requires an operator-owned orchestrator seat parent" });
  expect(receipt).toBeNull();
});

for (const connectedFirst of [true, false]) test(`root replay keeps its ${connectedFirst ? "granted" : "denied"} Telegram selection across connector change`,
  async () => withRegistryMode("sqlite", async () => {
    if (connectedFirst) connected(); else notSetUp();
    const attempt = `root_replay_${crypto.randomUUID()}`;
    const first = await launch("claude", null, undefined, {}, attempt);
    expect(first.response.status).toBe(202);
    expect(first.receipt?.launchProfile.mcpServers).toEqual(connectedFirst ? ["viewer", "telegram"] : ["viewer"]);
    if (connectedFirst) notSetUp(); else connected();
    const replay = await launch("claude", null, undefined, {}, attempt);
    expect(replay.response.status).not.toBe(409);
    expect(replay.receipt?.launchId).toBe(first.receipt?.launchId);
    expect(replay.receipt?.launchProfile.mcpServers).toEqual(first.receipt?.launchProfile.mcpServers);
  }));

test("an accepted explicit Telegram child replays its receipt after connector logout", async () => withRegistryMode("sqlite", async () => {
  connected();
  const seatId = seedSeat();
  const attempt = `explicit_replay_${crypto.randomUUID()}`;
  const first = await launch("claude", seatId, ["telegram"], {}, attempt);
  expect(first.response.status).toBe(202);
  clearTelegramConnection();
  const replay = await launch("claude", seatId, ["telegram"], {}, attempt);
  expect(replay.response.status).not.toBe(400);
  expect(replay.response.status).not.toBe(409);
  expect(replay.receipt?.launchId).toBe(first.receipt?.launchId);
}));

test("an accepted explicit Telegram child replays its receipt after seat rotation", async () => withRegistryMode("sqlite", async () => {
  connected();
  const seatId = seedSeat();
  const attempt = `explicit_replay_${crypto.randomUUID()}`;
  const first = await launch("claude", seatId, ["telegram"], {}, attempt);
  expect(first.response.status).toBe(202);
  rotateSeat(seatId);
  const replay = await launch("claude", seatId, ["telegram"], {}, attempt);
  expect(replay.response.status).not.toBe(400);
  expect(replay.response.status).not.toBe(409);
  expect(replay.receipt?.launchId).toBe(first.receipt?.launchId);
}));

for (const mode of ["off", "sqlite"] as const) test(`the ${mode} deferred seat children reach both production hosts with Telegram`, async () => withRegistryMode(mode, async () => {
  const token = connected();
  const seatId = seedSeat();
  for (const engine of ["claude", "codex"] as const) {
    const probe = deferredLaunch(engine, token);
    const { response, receipt } = await launch(engine, seatId, ["telegram"], probe.overrides);
    expect(response.status).toBe(202);
    expect(receipt?.launchProfile.mcpServers).toContain("telegram");
    await Promise.all(probe.work.map((work) => work()));
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenMatches).toBe(true);
    expect(probe.evidence.telegramDefinition).toMatchObject(engine === "claude"
      ? { type: "http", url: telegramMcpUrl(), headers: { Authorization: `Bearer \${${TELEGRAM_CONNECTOR_TOKEN_ENV}}` } }
      : { url: telegramMcpUrl(), bearer_token_env_var: TELEGRAM_CONNECTOR_TOKEN_ENV, enabled: true });
  }
}));

for (const mode of ["off", "sqlite"] as const) test(`the ${mode} seat builder reaches both production hosts with Telegram`, async () => withRegistryMode(mode, async () => {
  const token = connected();
  for (const engine of ["claude", "codex"] as const) {
    const probe = deferredLaunch(engine, token);
    const attempt = `seat_${crypto.randomUUID()}`;
    const seatDependencies = seatLaunchDependencies(engine, probe);
    const { folder, project } = projectFolder();
    const result = await executeOrchestratorSeatRequest({
      project, mandate: "own test board",
      clientRequestId: attempt, engine, model: defaultModelFor(engine), cwd: folder,
    }, seatDependencies);
    if (result.status !== 202) throw new Error(JSON.stringify(result.body));
    expect(registry.spawnReceiptForClientAttempt(attempt)?.launchProfile.mcpServers).toEqual(["viewer", "telegram"]);
    await Promise.all(probe.work.map((work) => work()));
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenMatches).toBe(true);
    expect(probe.evidence.telegramDefinition).toMatchObject(engine === "claude"
      ? { url: telegramMcpUrl() }
      : { url: telegramMcpUrl(), bearer_token_env_var: TELEGRAM_CONNECTOR_TOKEN_ENV, enabled: true });
  }
}));

for (const mode of ["off", "sqlite"] as const) test(`the ${mode} ungranted children reach both hosts without a Telegram token`, async () => withRegistryMode(mode, async () => {
  const token = connected();
  const seatId = seedSeat();
  for (const engine of ["claude", "codex"] as const) {
    const probe = deferredLaunch(engine, token);
    const { response } = await launch(engine, seatId, undefined, probe.overrides);
    expect(response.status).toBe(202);
    await Promise.all(probe.work.map((work) => work()));
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
  }
}));

/** A conversation that holds the Telegram grant durably and whose host is
    gone: reserved through real admission while the connector was connected. */
async function grantedConversationWithoutHost(engine: "claude" | "codex") {
  connected();
  const seatId = seedSeat();
  const { response, receipt } = await launch(engine, seatId, ["telegram"]);
  expect(response.status).toBe(202);
  const sid = crypto.randomUUID();
  const artifactPath = path.join(sandbox, `${sid}.jsonl`);
  fs.writeFileSync(artifactPath, "{}\n");
  const settled = registry.settleSpawn(receipt!.launchId, { key: { engine, sessionId: sid },
    artifactPath, cwd, accountId: `${engine}-test`, status: "idle", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null });
  expect(settled.kind).toBe("settled");
  return { conversationId: receipt!.conversationId, artifactPath, seatId };
}

/** The operator's send, through the production admission and recovery: only
    the engine process behind the launch is synthetic. */
async function sendToGoneHost(engine: "claude" | "codex", target: { conversationId: string; artifactPath: string },
  probe: ReturnType<typeof deferredLaunch>, origin: MessageOrigin = { kind: "operator" }, idleContinuation = false) {
  const refusals: string[] = [];
  /* The runtime host holds no session for this conversation: its host is gone. */
  const client = { ...probe.client, readSession: async () => null } as RuntimeHostClient;
  const result = await enqueueStructuredMessage({
    path: target.artifactPath, conversationId: target.conversationId,
    clientMessageId: `telegram_send_${crypto.randomUUID()}`, text: "are you there?", origin,
  }, {
    ...(idleContinuation ? { idleContinuationAllowed: () => true, republish: async () => false } : {}),
    enabled: () => true,
    client: () => client,
    registry: () => registry,
    kick: () => {},
    requestMigrationTick: () => {},
    recover: async (request, recoveryDependencies) => {
      try {
        return await recoverDeadStructuredConversation(request, {
          ...recoveryDependencies,
          transportAvailable: () => true,
          resolveAccount: () => launchAccount(engine),
          requestDeliveryDrain: () => {},
          spawn: (input) => spawnStructuredConversation(input, { startHost: probe.startHost }),
        });
      } catch (error) {
        refusals.push(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
  });
  return { result, refusals };
}

for (const engine of ["claude", "codex"] as const) test(`a message to a ${engine} conversation whose host is gone relaunches it without Telegram while the connector is disconnected`,
  async () => withRegistryMode("sqlite", async () => {
    const target = await grantedConversationWithoutHost(engine);
    signedInWith({ status: "error", errorCode: "connector_failed" });
    const repair = repairPort(false);
    const probe = deferredLaunch(engine, null, undefined, undefined, true);
    const { refusals } = await sendToGoneHost(engine, target, probe);
    expect(repair.checks).toBe(1);
    /* The relaunch reaches the engine. The synthetic protocol stops it there,
       so the only refusal recovery may report is that stop. */
    expect(refusals.join(" | ")).not.toContain("elegram");
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
    expect(probe.evidence.runNotice).toBe(TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE);
    expect(TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE.split("\n")).toHaveLength(1);
    /* The grant is durable: this run went without the tool, the record did not. */
    expect(registry.conversation(target.conversationId as `conversation_${string}`)?.generations.at(-1)?.launchProfile.mcpServers)
      .toEqual(["viewer", "telegram"]);
    /* Reconnected, the next start of the same conversation carries the tool again. */
    const token = connected();
    const reconnected = deferredLaunch(engine, token, undefined, undefined, true);
    await sendToGoneHost(engine, target, reconnected);
    expect(reconnected.evidence.reachedEngine).toBe(true);
    expect(reconnected.evidence.tokenMatches).toBe(true);
    expect(reconnected.evidence.telegramDefinition).toBeTruthy();
    expect(reconnected.evidence.runNotice).toBeNull();
  }));

for (const engine of ["claude", "codex"] as const) test(`a ${engine} relaunch whose Telegram grant was revoked stays refused while the connector is disconnected`,
  async () => withRegistryMode("sqlite", async (sqlitePath) => {
    const target = await grantedConversationWithoutHost(engine);
    const granted = registry.conversation(target.conversationId as `conversation_${string}`)!.generations.at(-1)!.launchProfile;
    expect(granted.mcpServers).toContain("telegram");
    rewriteSqliteRow(sqlitePath, "conversations", target.seatId, row => {
      (row.generations as { launchProfile: { mcpServers: string[] } }[]).at(-1)!.launchProfile.mcpServers = ["viewer"];
    });
    clearTelegramConnection();
    const revoked = beginLegacySpawnFixture(registry, { engine, cwd, transport: "structured",
      accountId: `${engine}-test`, conversationId: target.conversationId as `conversation_${string}`,
      purpose: "resume-successor", origin: { kind: "successor" }, expectedArtifactPath: target.artifactPath,
      launchProfile: granted });
    if (revoked.kind !== "created") throw new Error("resume reservation was unavailable");
    expect(revoked.receipt.launchProfile.mcpServers).toEqual(["viewer"]);
    const probe = deferredLaunch(engine, null);
    await expect(probe.startHost({ engine, receipt: revoked.receipt,
      spec: { command: engine, cwd, windowName: "resume", engine, transcript: target.artifactPath, launchProfile: granted },
      account: launchAccount(engine), prompt: "", registry, client: probe.client,
    }, "test-capability")).rejects.toThrow(TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH);
    expect(probe.evidence.reachedEngine).toBe(false);
    connected();
  }));

test("a sign-out between admission and deferred host start starts the granted child without the tool", async () => {
  for (const engine of ["claude", "codex"] as const) {
    const token = connected();
    const seatId = seedSeat();
    const probe = deferredLaunch(engine, token);
    const { response, receipt } = await launch(engine, seatId, ["telegram"], probe.overrides);
    expect(response.status).toBe(202);
    expect(receipt?.launchProfile.mcpServers).toContain("telegram");
    notSetUp();
    await Promise.all(probe.work.map((work) => work()));
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
    expect(registry.spawnReceiptForClientAttempt(receipt!.clientAttemptId!)?.error ?? "").not.toContain("elegram");
  }
  connected();
});

for (const engine of ["claude", "codex"] as const) test(`revoking the seat during ${engine} account resolution refuses the explicit Telegram grant`,
  async () => withRegistryMode("sqlite", async (sqlitePath) => {
    const token = connected();
    const seatId = seedSeat();
    const probe = deferredLaunch(engine, token);
    const account = launchAccount(engine);
    const { response, receipt } = await launch(engine, seatId, ["telegram"], {
      ...probe.overrides,
      resolveHealthySpawnAccount: async () => {
        rewriteSqliteRow(sqlitePath, "conversations", seatId, row => {
          (row.generations as { launchProfile: { mcpServers: string[] } }[]).at(-1)!.launchProfile.mcpServers = ["viewer"];
        });
        return account;
      },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "telegram MCP grant was revoked during spawn admission" });
    expect(receipt?.launchProfile.mcpServers).toEqual(["viewer"]);
    await Promise.all(probe.work.map(work => work()));
    expect(probe.evidence.reachedEngine).toBe(false);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
  }));

for (const engine of ["claude", "codex"] as const) test(`revoking the seat before deferred ${engine} startup refuses the explicit Telegram grant`,
  async () => withRegistryMode("sqlite", async (sqlitePath) => {
    const token = connected();
    const seatId = seedSeat();
    const probe = deferredLaunch(engine, token);
    const { response, receipt } = await launch(engine, seatId, ["telegram"], probe.overrides);
    expect(response.status).toBe(202);
    expect(receipt?.launchProfile.mcpServers).toContain("telegram");
    rewriteSqliteRow(sqlitePath, "conversations", seatId, row => {
      (row.generations as { launchProfile: { mcpServers: string[] } }[]).at(-1)!.launchProfile.mcpServers = ["viewer"];
    });
    await Promise.all(probe.work.map(work => work()));
    expect(registry.spawnReceiptForClientAttempt(receipt!.clientAttemptId!)).toMatchObject({
      state: "failed", error: "telegram MCP grant was revoked before launch",
    });
    expect(probe.evidence.reachedEngine).toBe(false);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
  }));

for (const engine of ["claude", "codex"] as const) test(`revoking the seat while a ${engine} launch waits for Telegram to reconnect refuses the launch`,
  async () => withRegistryMode("sqlite", async (sqlitePath) => {
    connected();
    const seatId = seedSeat();
    const token = signedInWith({ status: "error", errorCode: "connector_failed" });
    /* The health check the launch waits for brings the connection back, and
       the seat loses its grant while it runs. */
    const repair = { checks: 0 };
    setTelegramLaunchRepairForTests({
      healthCheck: async () => {
        repair.checks += 1;
        rewriteSqliteRow(sqlitePath, "conversations", seatId, row => {
          (row.generations as { launchProfile: { mcpServers: string[] } }[]).at(-1)!.launchProfile.mcpServers = ["viewer"];
        });
        signedInWith({ status: "connected", errorCode: null });
      },
      waitMs: 2_000,
      cooldownMs: 0,
    });
    const probe = deferredLaunch(engine, token);
    const { response, receipt } = await launch(engine, seatId, ["telegram"], probe.overrides);
    expect(response.status).toBe(202);
    expect(receipt?.launchProfile.mcpServers).toContain("telegram");
    await Promise.all(probe.work.map(work => work()));
    expect(repair.checks).toBe(1);
    expect(registry.spawnReceiptForClientAttempt(receipt!.clientAttemptId!)).toMatchObject({
      state: "failed", error: TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH,
    });
    expect(probe.evidence.reachedEngine).toBe(false);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
    connected();
  }));

test("Claude rechecks the seat grant after async auth and before token injection",async () => withRegistryMode("sqlite", async (sqlitePath) => {
  const token = connected();
  const seatId = seedSeat();
  const probe = deferredLaunch("claude", token, undefined, () => {
    rewriteSqliteRow(sqlitePath, "conversations", seatId, row => {
      (row.generations as { launchProfile: { mcpServers: string[] } }[]).at(-1)!.launchProfile.mcpServers = ["viewer"];
    });
  });
  const { response, receipt } = await launch("claude", seatId, ["telegram"], probe.overrides);
  expect(response.status).toBe(202);
  await Promise.all(probe.work.map(work => work()));
  expect(registry.spawnReceiptForClientAttempt(receipt!.clientAttemptId!)).toMatchObject({
    state: "failed", error: "telegram MCP grant was revoked before launch",
  });
  expect(probe.evidence.reachedEngine).toBe(false);
  expect(probe.evidence.tokenPresent).toBe(false);
  expect(probe.evidence.telegramDefinition).toBeFalsy();
}));

for (const engine of ["claude", "codex"] as const) test(`a rotated seat cannot delegate Telegram to a new ${engine} child`,
  async () => withRegistryMode("sqlite", async () => {
    const token = connected();
    const seatId = seedSeat();
    rotateSeat(seatId);
    expect(registry.conversation(seatId as `conversation_${string}`)?.generations.at(-1)?.launchProfile.mcpServers)
      .toContain("telegram");
    const probe = deferredLaunch(engine, token);
    const { response, receipt } = await agentLaunch(engine, seatId, probe.overrides);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "telegram MCP orchestrator seat is no longer active" });
    expect(receipt).toMatchObject({ state: "failed", error: "telegram MCP orchestrator seat is no longer active" });
    await Promise.all(probe.work.map(work => work()));
    expect(probe.evidence.reachedEngine).toBe(false);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
  }));

for (const engine of ["claude", "codex"] as const) test(`rotating a seat before deferred ${engine} startup revokes its Telegram child`,
  async () => withRegistryMode("sqlite", async () => {
    const token = connected();
    const seatId = seedSeat();
    const probe = deferredLaunch(engine, token);
    const { response, receipt } = await agentLaunch(engine, seatId, probe.overrides);
    expect(response.status).toBe(202);
    expect(receipt?.launchProfile.mcpServers).toContain("telegram");
    rotateSeat(seatId);
    await Promise.all(probe.work.map(work => work()));
    expect(registry.spawnReceiptForClientAttempt(receipt!.clientAttemptId!)).toMatchObject({
      state: "failed", error: "telegram MCP orchestrator seat is no longer active",
    });
    expect(probe.evidence.reachedEngine).toBe(false);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
  }));

test("an ended deputy capability cannot delegate its seat's Telegram grant", async () => withRegistryMode("sqlite", async () => {
  const token = connected();
  const seatId = seedSeat();
  const capability = endedDeputyCapability(seatId);
  const probe = deferredLaunch("claude", token);
  const { response, receipt } = await launchWithAgentCapability("claude", capability, probe.overrides);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: "telegram MCP requires the orchestrator seat's own spawn capability" });
  expect(receipt).toBeNull();
  await Promise.all(probe.work.map(work => work()));
  expect(probe.evidence.reachedEngine).toBe(false);
  expect(probe.evidence.tokenPresent).toBe(false);
  expect(probe.evidence.telegramDefinition).toBeFalsy();
}));

test("a conflicting Codex account definition ends the granted launch with a named refusal", async () => {
  const token = connected();
  const seatId = seedSeat();
  const probe = deferredLaunch("codex", token, {
    viewer: { command: "viewer-mcp" }, telegram: { command: "unrelated-server" },
  });
  const { response, receipt } = await launch("codex", seatId, ["telegram"], probe.overrides);
  expect(response.status).toBe(202);
  await Promise.all(probe.work.map((work) => work()));
  expect(probe.evidence.telegramDefinition).toBeNull();
  expect(registry.spawnReceiptForClientAttempt(receipt!.clientAttemptId!)).toMatchObject({
    state: "failed", error: "telegram MCP account definition conflicts with operator connector",
  });
});

/* ── What a launch does about each state of the Telegram connection ───────── */

for (const engine of ["claude", "codex"] as const) test(`a message to a ${engine} conversation whose host is gone reconnects Telegram and relaunches it with the tool`,
  async () => withRegistryMode("sqlite", async () => {
    const target = await grantedConversationWithoutHost(engine);
    /* A credential is stored and the last health check failed: the connector
       did not come up after a restart. No login is needed to fix that. */
    const token = signedInWith({ status: "error", errorCode: "connector_failed" });
    const repair = repairPort(true);
    const probe = deferredLaunch(engine, token, undefined, undefined, true);
    const { refusals } = await sendToGoneHost(engine, target, probe);
    expect(refusals.join(" | ")).not.toContain("elegram");
    expect(repair.checks).toBe(1);
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenMatches).toBe(true);
    expect(probe.evidence.telegramDefinition).toBeTruthy();
    expect(probe.evidence.runNotice).toBeNull();
    /* A connection that reads connected is left alone by the next launch. */
    const again = deferredLaunch(engine, token, undefined, undefined, true);
    await sendToGoneHost(engine, target, again);
    expect(repair.checks).toBe(1);
    expect(again.evidence.tokenMatches).toBe(true);
  }));

for (const engine of ["claude", "codex"] as const) test(`after a self-update a ${engine} relaunch replaces the previous release's connector and starts with the tool`,
  async () => withRegistryMode("sqlite", async () => {
    const target = await grantedConversationWithoutHost(engine);
    /* The observed state: the connector started by the previous release runs
       on, the new release kept refusing it, and every check ended in this
       error. */
    const token = signedInWith({ status: "error", errorCode: "bridge_failed" });
    const earlier = startConnectorFromRelease(path.join(sandbox, `release-a-${engine}`));
    let started: number[] = [];
    try {
      await asRelease(path.join(sandbox, `release-b-${engine}`), async () => {
        const { service, calls } = releaseTakeover(token);
        started = calls.pids;
        /* The production health check, over the production supervisor. */
        setTelegramLaunchRepairForTests({ healthCheck: async () => { await service.checkHealth(); }, waitMs: 5_000 });
        const probe = deferredLaunch(engine, token, undefined, undefined, true);
        const { refusals } = await sendToGoneHost(engine, target, probe);
        expect(refusals.join(" | ")).not.toContain("elegram");
        expect(probe.evidence.reachedEngine).toBe(true);
        expect(probe.evidence.tokenMatches).toBe(true);
        expect(probe.evidence.telegramDefinition).toBeTruthy();
        expect(probe.evidence.runNotice).toBeNull();
        /* One connector: the new release's own, which replaced the earlier one. */
        expect(calls.spawns).toBe(1);
        expect(() => process.kill(earlier.pid, 0)).toThrow();
        expect(telegramOperatorAction()).toBeNull();
        await stopTelegramConnector();
      });
    } finally {
      endConnectorProcess(earlier.pid);
      for (const pid of started) endConnectorProcess(pid);
      connected();
    }
  }), 30_000);

for (const engine of ["claude", "codex"] as const) test(`a ${engine} relaunch where Telegram is not set up leaves the server out and asks nobody`,
  async () => withRegistryMode("sqlite", async () => {
    const target = await grantedConversationWithoutHost(engine);
    notSetUp();
    const repair = repairPort(true);
    const probe = deferredLaunch(engine, null, undefined, undefined, true);
    const { refusals } = await sendToGoneHost(engine, target, probe);
    expect(refusals.join(" | ")).not.toContain("elegram");
    expect(repair.checks).toBe(0);
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
    expect(telegramOperatorAction()).toBeNull();
    /* The grant recorded earlier stays on the record. */
    expect(registry.conversation(target.conversationId as `conversation_${string}`)?.generations.at(-1)?.launchProfile.mcpServers)
      .toEqual(["viewer", "telegram"]);
    connected();
  }));

for (const engine of ["claude", "codex"] as const) test(`a new ${engine} agent starts without the tool while Telegram waits for the operator to sign in`,
  async () => withRegistryMode("sqlite", async () => {
    connected();
    const seatId = seedSeat();
    /* Telegram ended the session: only a login with a code brings it back. */
    signedInWith({ status: "expired", errorCode: null });
    const repair = repairPort(true);
    const probe = deferredLaunch(engine, null);
    const { response, receipt } = await launch(engine, seatId, ["telegram"], probe.overrides);
    expect(response.status).toBe(202);
    /* The grant is recorded, so the tool returns after the operator signs in. */
    expect(receipt?.launchProfile.mcpServers).toEqual(["viewer", "telegram"]);
    await Promise.all(probe.work.map((work) => work()));
    expect(repair.checks).toBe(0);
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
    expect(probe.evidence.runNotice).toBe(TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE);
    expect(telegramOperatorAction()).toBe("sign_in");
    connected();
  }));

type RotationState = { name: string; arrange: () => string | null; restores: boolean; granted: boolean; tool: boolean };
const ROTATION_STATES: RotationState[] = [
  { name: "Telegram is connected", arrange: () => connected(), restores: false, granted: true, tool: true },
  { name: "Telegram is not set up", arrange: () => { notSetUp(); return null; }, restores: false, granted: false, tool: false },
  { name: "the connector is down and comes back", arrange: () => signedInWith({ status: "error", errorCode: "connector_failed" }), restores: true, granted: true, tool: true },
  { name: "the connector is down and stays down", arrange: () => signedInWith({ status: "error", errorCode: "connector_failed" }), restores: false, granted: true, tool: false },
  { name: "the record was never published for the stored credential", arrange: () => { connected(); clearTelegramConnection(); return readTelegramSession()!.connectorToken; }, restores: true, granted: true, tool: true },
  { name: "Telegram ended the session", arrange: () => signedInWith({ status: "expired", errorCode: null }), restores: true, granted: true, tool: false },
];

for (const state of ROTATION_STATES) for (const engine of ["claude", "codex"] as const) test(`the ${engine} orchestrator rotates while ${state.name}`,
  async () => withRegistryMode("sqlite", async () => {
    /* The observed seat: it holds the Telegram grant and its host is gone. */
    connected();
    const seatId = seedSeat();
    const project = seatProjects.get(seatId)!;
    const token = state.arrange();
    repairPort(state.restores);
    const probe = deferredLaunch(engine, state.tool ? token : null);
    const attempt = `rotation_${crypto.randomUUID()}`;
    const seatDependencies = seatLaunchDependencies(engine, probe);
    /* The production rotation entry: the route and the agent tool both call it. */
    const result = await executeOrchestratorRotation({
      project, clientRequestId: attempt, engine, model: defaultModelFor(engine), cwd: seatFolders.get(seatId)!,
    }, seatDependencies);
    if (result.status !== 202) throw new Error(JSON.stringify(result.body));
    expect(result.body).toMatchObject({ rotatedFrom: { conversationId: seatId } });
    expect(registry.spawnReceiptForClientAttempt(attempt)?.launchProfile.mcpServers)
      .toEqual(state.granted ? ["viewer", "telegram"] : ["viewer"]);
    await Promise.all(probe.work.map((work) => work()));
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenPresent).toBe(state.tool);
    if (state.tool) expect(probe.evidence.tokenMatches).toBe(true);
    expect(Boolean(probe.evidence.telegramDefinition)).toBe(state.tool);
    expect(registry.spawnReceiptForClientAttempt(attempt)?.error ?? "").not.toContain("elegram");
    connected();
  }));

type Team = { owner: Member; teammate: Member; token: string };
/** The owner's root in a project a teammate shares; its host is gone. */
async function withSharedOwnerRoot(engine: "claude" | "codex",
  run: (team: Team, root: { conversationId: string; artifactPath: string; project: string }) => Promise<void>): Promise<void> {
  const originalState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(sandbox, `shared-${crypto.randomUUID()}`);
  resetTeamStoreForTests();
  try {
    await withRegistryMode("sqlite", async () => {
      setAgentRegistryForTests(registry);
      const token = connected();
      const store = teamStore();
      const at = "2026-01-01T00:00:00.000Z";
      const person = (id: string, role: Member["role"]): Member => {
        const member: Member = { id, name: id, role, status: "active", color: "teal", telegram: null, createdAt: at, createdBy: "claim", revokedAt: null };
        store.insertMember(member);
        return member;
      };
      const owner = person("m_owner", "owner"), teammate = person("m_teammate", "member");
      const project = projectForCwd(cwd)!;
      const { workspace } = createWorkspace(store, owner, { id: `w_${"e".repeat(32)}`, name: "Project", projects: [project] });
      store.putWorkspaceMember(workspace.id, teammate.id, "member", owner.id, at);
      const cookie = `${MEMBER_COOKIE}=${mintSession(store, owner.id, "telegram", { surface: "desktop", browser: "chrome" }).value}`;
      const { receipt } = await launch(engine, null, undefined, {}, undefined, undefined, { cookie });
      const sessionId = crypto.randomUUID(), artifactPath = path.join(sandbox, `${sessionId}.jsonl`);
      fs.writeFileSync(artifactPath, "{}\n");
      expect(registry.settleSpawn(receipt!.launchId, { key: { engine, sessionId }, artifactPath, cwd, accountId: `${engine}-test`,
        status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null }).kind).toBe("settled");
      expect(storedServers(receipt!.conversationId)).toEqual(["viewer", "telegram"]);
      await run({ owner, teammate, token }, { conversationId: receipt!.conversationId, artifactPath, project });
    });
  } finally {
    setAgentRegistryForTests(null);
    resetTeamStoreForTests();
    process.env.LLV_STATE_DIR = originalState;
  }
}
const storedServers = (id: string) => registry.conversation(id as `conversation_${string}`)!.generations.at(-1)!.launchProfile.mcpServers;

for (const who of ["owner", "teammate"] as const) test(`a file-backed rotation keeps the ${who}'s connector scope through replay`,
  async () => withSharedOwnerRoot("claude", async (team, root) => {
    const seed = { project: root.project, conversationId: root.conversationId, clientRequestId: "file-seat-seed" };
    expect(beginOrchestratorSeatIntent({ ...seed, mode: "existing", mandate: "Inspect the project" }).kind).toBe("begun");
    expect(completeOrchestratorSeatIntent({ ...seed, path: root.artifactPath }).kind).toBe("activated");
    saveRoleOverrides({ orchestrator: { promptScaffold: "界".repeat(11_000) } });
    const probe = deferredLaunch("claude", team.token);
    const deps = seatLaunchDependencies("claude", probe, {
      ...internalServiceHeaders("orchestrator"), "x-llv-spawn-capability": ensureOperatorSpawnCapability(),
    });
    const spawn = deps.spawn;
    let attempts = 0;
    deps.spawn = async (body, autonomous, admission) => {
      expect(admission?.seatRulesInFile).toBe(true);
      expect(admission?.workspace?.memberId).toBe(who === "owner" ? undefined : team.teammate.id);
      if (++attempts === 1) return { status: 409, body: { code: "AUTO_UPDATE_DRAIN" } };
      return spawn(body, autonomous, admission);
    };
    const request = { project: root.project, clientRequestId: "file-seat-rotation", engine: "claude", model: defaultModelFor("claude"), cwd };
    const rotate = () => executeOrchestratorRotation(request, deps, { kind: "operator", conversationId: null }, { workspaceMemberId: team[who].id });
    expect((await rotate()).body.code).toBe("launch_held_for_update");
    expect(orchestratorSeatFor(root.project).pending).toMatchObject({ linkedRotation: "file", telegramGrant: who === "owner" });
    const result = await rotate();
    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(attempts).toBe(2);
    const profile = registry.spawnReceiptForClientAttempt(request.clientRequestId)?.launchProfile;
    expect(profile?.mcpServers).toEqual(who === "owner" ? ["viewer", "telegram"] : ["viewer"]);
    expect(profile?.workspace?.memberId).toBe(who === "owner" ? undefined : team.teammate.id);
    await Promise.all(probe.work.map(work => work()));
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenPresent).toBe(who === "owner");
    expect(Boolean(probe.evidence.telegramDefinition)).toBe(who === "owner");
  }));

for (const engine of ["claude", "codex"] as const) test(`idle continuation after a cleared ${engine} host claim respects the sending agent's workspace`,
  async () => withSharedOwnerRoot(engine, async ({ teammate, token }, root) => {
    const sender = await agentOf(teammate);
    const generation = registry.conversationForPath(root.artifactPath)!.generations.at(-1)!;
    const entry = registry.hostEntry({ engine, sessionId: generation.id })!;
    registry.upsert({ ...entry, status: "dead", structuredHost: null,
      hostExitProcess: { pid: 2_147_483_647, startIdentity: "exited-start", bootEpoch: "exited-boot" } });
    const probe = deferredLaunch(engine, token, undefined, undefined, true);
    await sendToGoneHost(engine, root, probe, { kind: "agent", conversationId: sender.conversationId }, true);
    expect(probe.evidence.reachedEngine).toBe(true);
    expect(probe.evidence.tokenPresent).toBe(false);
    expect(probe.evidence.telegramDefinition).toBeFalsy();
    expect(storedServers(root.conversationId)).toEqual(["viewer", "telegram"]);
  }));

for (const engine of ["claude", "codex"] as const) test(`a teammate's message wakes the owner's ${engine} agent without Telegram, and the owner's next one brings it back`,
  async () => withSharedOwnerRoot(engine, async ({ owner, teammate, token }, root) => {
    const wake = async (member: Member) => {
      admitConversationMember({ kind: "member", memberId: member.id }, root.conversationId);
      const probe = deferredLaunch(engine, token, undefined, undefined, true);
      await sendToGoneHost(engine, root, probe);
      expect(probe.evidence.reachedEngine).toBe(true);
      expect(storedServers(root.conversationId)).toEqual(["viewer", "telegram"]);
      return { token: probe.evidence.tokenPresent, server: Boolean(probe.evidence.telegramDefinition) };
    };
    expect(await wake(teammate)).toEqual({ token: false, server: false });
    expect(await wake(owner)).toEqual({ token: true, server: true });
    /* Every start asks this question; an unreadable seat record withholds. */
    const withheld = () => telegramWithheld(id => registry.conversation(id as `conversation_${string}`), root.conversationId);
    expect(withheld()).toBe(false);
    damageStoredSeatRecord();
    expect(withheld()).toBe(true);
  }));

test("an unreadable team store starts the owner's agent without Telegram", async () => withSharedOwnerRoot("claude", async ({ token }, root) => {
  resetTeamStoreForTests();
  const directory = path.join(process.env.LLV_STATE_DIR!, "team");
  for (const file of fs.readdirSync(directory)) fs.writeFileSync(path.join(directory, file), "not a database");
  const probe = deferredLaunch("claude", token);
  await sendToGoneHost("claude", root, probe);
  expect(probe.evidence).toMatchObject({ reachedEngine: true, tokenPresent: false, telegramDefinition: undefined });
}));

test("a member cannot seat the owner's Telegram conversation, and a seat bound earlier starts without it", async () => withSharedOwnerRoot("claude", async ({ owner, teammate, token }, root) => {
  const mandates: string[] = [];
  const deps = { ...seatLaunchDependencies("claude", deferredLaunch("claude", null)),
    resolveProject: (project: string) => ({ project, displayName: project }),
    deliver: async (message: { conversationId: string }) => { mandates.push(message.conversationId); return { ok: true as const, outcome: "delivered" as const }; },
    conversationTarget: () => ({ kind: "eligible", conversationId: root.conversationId, path: root.artifactPath, cwd, project: root.project,
      engine: "claude", model: defaultModelFor("claude") }) } as unknown as SeatCommandDependencies;
  const designate = (member: Member, clientRequestId: string) => executeOrchestratorSeatRequest(
    { project: root.project, clientRequestId, mandate: "Own it", conversationId: root.conversationId }, deps, null, { workspaceMemberId: member.id });
  expect(await designate(teammate, "adopt-by-member")).toMatchObject({ status: 409, body: { code: "telegram_owner_required" } });
  expect(mandates).toEqual([]);
  expect(orchestratorSeatFor(root.project).active).toBeNull();

  expect((await designate(owner, "adopt-by-owner")).status).toBe(200);
  expect(mandates).toEqual([root.conversationId]);
  const wake = async () => {
    admitConversationMember({ kind: "member", memberId: owner.id }, root.conversationId);
    const probe = deferredLaunch("claude", token);
    await sendToGoneHost("claude", root, probe);
    expect(probe.evidence.reachedEngine).toBe(true);
    return probe.evidence.tokenPresent;
  };
  expect(await wake()).toBe(true);
  /* A designation recorded before members were refused keeps its binding. */
  const bound = beginOrchestratorSeatIntent({ project: root.project, mandate: "Own it", clientRequestId: "adopt-before-refusal", mode: "existing",
    conversationId: root.conversationId, engine: "claude", model: defaultModelFor("claude"), promptVersion: null,
    workspace: { memberId: teammate.id, workspaceId: `w_${"e".repeat(32)}` } });
  expect(bound.kind).toBe("begun");
  completeOrchestratorSeatIntent({ project: root.project, clientRequestId: "adopt-before-refusal", conversationId: root.conversationId,
    path: root.artifactPath, accountId: null } as Parameters<typeof completeOrchestratorSeatIntent>[0]);
  expect(orchestratorSeatFor(root.project).active?.workspace?.memberId).toBe(teammate.id);
  expect(await wake()).toBe(false);
}));

const read = (id: string) => registry.conversation(id as `conversation_${string}`);
/** A settled role-free agent of this person, and the capability it calls with. */
async function agentOf(member: Member) {
  const cookie = `${MEMBER_COOKIE}=${mintSession(teamStore(), member.id, "telegram", { surface: "desktop", browser: "chrome" }).value}`;
  return settledAgent((await launch("claude", null, undefined, {}, undefined, undefined, { cookie })).receipt);
}
function settledAgent(receipt: Awaited<ReturnType<typeof launch>>["receipt"], engine: "claude" | "codex" = "claude") {
  const sessionId = crypto.randomUUID(), artifactPath = path.join(sandbox, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, "{}\n");
  registry.settleSpawn(receipt!.launchId, { key: { engine, sessionId }, artifactPath, cwd, accountId: `${engine}-test`,
    status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  return { conversationId: receipt!.conversationId, artifactPath, capability: registry.rotateSpawnCapabilityForReceipt(receipt!.launchId) };
}

for (const engine of ["claude", "codex"] as const) test(`a teammate's agent wakes the owner's ${engine} agent without Telegram, directly or through another of the owner's agents`,
  async () => withSharedOwnerRoot(engine, async ({ owner, teammate, token }, root) => {
    setCallerConversationResolverForTests(digest => registry.conversationIdForSpawnCapabilityDigest(digest));
    try {
      /* The real send route and delivery admission; only the engine is synthetic. */
      const wake = async (capability: string) => {
        const probe = deferredLaunch(engine, token, undefined, undefined, true);
        setConversationHostDependenciesForTests({ enqueueStructuredMessage: (async (request: { origin?: MessageOrigin }) => {
          await sendToGoneHost(engine, root, probe, request.origin);
          return { ok: false, structured: true, outcome: "failed", status: 409, error: "synthetic engine stopped" };
        }) as never });
        await conversationHostPOST(new NextRequest("http://127.0.0.1/api/conversation-host", { method: "POST",
          headers: { host: "127.0.0.1", "content-type": "application/json", "x-llv-spawn-capability": capability },
          body: JSON.stringify({ pid: null, path: root.artifactPath, conversationId: root.conversationId, clientMessageId: `relay_${crypto.randomUUID()}`,
            text: "read Telegram and tell me", images: [], policy: "steer-or-queue" }) }));
        expect(probe.evidence.reachedEngine).toBe(true);
        return { token: probe.evidence.tokenPresent, server: Boolean(probe.evidence.telegramDefinition) };
      };
      const ownerWrites = (id: string) => admitConversationMember({ kind: "member", memberId: owner.id }, id);
      const mate = await agentOf(teammate), mine = await agentOf(owner);
      expect(await wake(mine.capability)).toEqual({ token: true, server: true });
      expect(await wake(mate.capability)).toEqual({ token: false, server: false });
      /* The teammate's agent writes to the owner's other agent, which passes it on. */
      ownerWrites(root.conversationId);
      expect(await wake(mine.capability)).toEqual({ token: true, server: true });
      await deliverConversationMessage({ pid: null, path: mine.artifactPath, conversationId: mine.conversationId, text: "ask the other agent", images: [],
        origin: { kind: "agent", role: "agent", conversationId: mate.conversationId } }, { recover: async () => null });
      expect(await wake(mine.capability)).toEqual({ token: false, server: false });
      ownerWrites(mine.conversationId); ownerWrites(root.conversationId);
      /* The turn that message opened runs on: the owner's next one only waits behind it. */
      expect(await wake(mine.capability)).toEqual({ token: false, server: false });
      ownerWrites(root.conversationId);
      const child = async () => {
        const { response, receipt } = await launchWithAgentCapability("claude", mine.capability, {}, {});
        expect(response.status).toBe(202);
        return { agent: settledAgent(receipt), workspace: receipt!.launchProfile.workspace };
      };
      const launchedForTeammate = await child();
      expect(launchedForTeammate.workspace).toEqual({ memberId: teammate.id, workspaceId: `w_${"e".repeat(32)}` });
      expect(await (await launchWithAgentCapability("claude", mine.capability)).response.json())
        .toMatchObject({ error: "telegram MCP requires the installation owner's grant" });
      /* The owner's own turn opens. */
      recordTurnInput(read, mine.conversationId, { kind: "operator" }, true, false);
      expect(await wake(mine.capability)).toEqual({ token: true, server: true });
      const launchedForOwner = await child();
      expect(launchedForOwner.workspace).toBeUndefined();
      expect(await wake(launchedForOwner.agent.capability)).toEqual({ token: true, server: true });
      /* The child keeps the authority it was launched with. */
      expect(await wake(launchedForTeammate.agent.capability)).toEqual({ token: false, server: false });
    } finally { setConversationHostDependenciesForTests(null); setCallerConversationResolverForTests(null); }
  }));

test("a sender whose authority cannot be read counts as a teammate, and every admission records it before a host starts", async () => withSharedOwnerRoot("claude", async ({ owner, teammate, token }, root) => {
  const withheld = () => telegramWithheld(read, root.conversationId);
  const ownerWrites = () => { admitConversationMember({ kind: "member", memberId: owner.id }, root.conversationId); expect(withheld()).toBe(false); };
  const unknown: MessageOrigin = { kind: "agent", role: "agent", conversationId: `conversation_${crypto.randomUUID()}` };
  const probe = deferredLaunch("claude", token);
  await sendToGoneHost("claude", root, probe, unknown);
  expect(probe.evidence).toMatchObject({ reachedEngine: true, tokenPresent: false, telegramDefinition: undefined });

  /* Task sends and spawn notices raise the host before they enqueue. */
  const mate = await agentOf(teammate);
  const origin: MessageOrigin = { kind: "agent", role: "agent", conversationId: mate.conversationId };
  ownerWrites();
  const atRecovery: boolean[] = [];
  const deliver = () => deliverConversationMessage({ pid: null, path: root.artifactPath, conversationId: root.conversationId, text: "task", images: [], origin },
    { recover: async () => { atRecovery.push(withheld()); return null; } });
  await deliver();
  expect(atRecovery).toEqual([true]);

  /* An agent's answer to an open question is input too. */
  ownerWrites();
  setCallerConversationResolverForTests(digest => registry.conversationIdForSpawnCapabilityDigest(digest));
  const atCommand: boolean[] = [];
  try {
    const answered = await handleRuntimeCommand(new NextRequest("http://127.0.0.1/api/runtime/answer", { method: "POST",
      headers: { host: "127.0.0.1", "content-type": "application/json", "x-llv-spawn-capability": mate.capability },
      body: JSON.stringify({ conversationId: root.conversationId, idempotencyKey: "agent-answer", attentionId: "question", resolution: "accept" }) }), "answer", {
      enabled: () => true, registry: () => registry,
      client: () => ({ command: async () => { atCommand.push(withheld()); return { operationId: "agent-answer", receipt: { status: "delivered" } }; } }) as never });
    expect(answered.status).toBe(200);
  } finally { setCallerConversationResolverForTests(null); }
  expect(atCommand).toEqual([true]);

  /* Authority that cannot be recorded delivers nothing. */
  ownerWrites();
  const write = spyOn(TeamStore.prototype, "admitConversationMember").mockImplementation(() => { throw new Error("fixture write refused"); });
  const refused = deferredLaunch("claude", token);
  try {
    expect((await sendToGoneHost("claude", root, refused, origin)).result).toMatchObject({ ok: false, status: 503, admission: "refused" });
    expect(await deliver()).toMatchObject({ ok: false, status: 503, admission: "refused" });
  } finally { write.mockRestore(); }
  expect(refused.evidence.reachedEngine).toBe(false);
  expect(atRecovery).toHaveLength(1);
}));

test("an installation seat keeps Telegram and its recorded author when a teammate's agent writes to it", async () => withSharedOwnerRoot("claude", async ({ owner, teammate, token }, root) => {
  const begun = beginOrchestratorSeatIntent({ project: root.project, mandate: "Own it", clientRequestId: "seat-by-owner", mode: "existing", conversationId: root.conversationId });
  expect(begun.kind).toBe("begun");
  completeOrchestratorSeatIntent({ project: root.project, clientRequestId: "seat-by-owner", conversationId: root.conversationId, path: root.artifactPath });
  admitConversationMember({ kind: "member", memberId: owner.id }, root.conversationId);
  const mate = await agentOf(teammate);
  const probe = deferredLaunch("claude", token);
  await sendToGoneHost("claude", root, probe, { kind: "agent", role: "agent", conversationId: mate.conversationId });
  expect(probe.evidence).toMatchObject({ reachedEngine: true, tokenMatches: true });
  expect(teamStore().latestConversationMember(root.conversationId)).toBe(owner.id);
}));

/** Gives the teammate the seat's project. */
function shareSeat(owner: Member, teammate: Member, seatId: string) {
  const project = seatProjects.get(seatId)!, workspaceId = `w_${"f".repeat(32)}`;
  createWorkspace(teamStore(), owner, { id: workspaceId, name: "Seat", projects: [project] });
  teamStore().putWorkspaceMember(workspaceId, teammate.id, "member", owner.id, "2026-01-01T00:00:00.000Z");
  return { project, workspaceId };
}
/** A settled agent the seat itself launched with Telegram. */
async function helperOf(engine: "claude" | "codex", seatId: string) {
  const { response, receipt } = await agentLaunch(engine, seatId);
  expect(response.status).toBe(202);
  expect(receipt!.launchProfile.mcpServers).toEqual(["viewer", "telegram"]);
  const helper = settledAgent(receipt, engine);
  // The fake initial host has already exited when the first wake arrives.
  const { releaseWorker } = await import("@/lib/state/workerSlots");
  expect(await releaseWorker(receipt!.workerGrant!.id, "verified-exit")).toBe(true);
  return helper;
}

for (const engine of ["claude", "codex"] as const) test(`a teammate's message to the owner's seat leaves its ${engine} helpers their Telegram, and one to a helper does not`,
  async () => withSharedOwnerRoot(engine, async ({ owner, teammate, token }) => {
    const seatId = seedSeat(), helper = await helperOf(engine, seatId), sibling = await helperOf(engine, seatId);
    shareSeat(owner, teammate, seatId);
    const wake = async (target: typeof helper, sender: string) => {
      const probe = deferredLaunch(engine, token, undefined, undefined, true);
      await sendToGoneHost(engine, target, probe, { kind: "agent", role: "agent", conversationId: sender });
      expect(probe.evidence.reachedEngine).toBe(true);
      return { token: probe.evidence.tokenPresent, server: Boolean(probe.evidence.telegramDefinition) };
    };
    const writes = (member: Member, id: string) => admitConversationMember({ kind: "member", memberId: member.id }, id);
    writes(teammate, seatId);
    expect(await wake(helper, seatId)).toEqual({ token: true, server: true });
    expect(await wake(sibling, helper.conversationId)).toEqual({ token: true, server: true });
    /* What the helper may reach in the team's projects still follows the seat's latest author. */
    expect(conversationWorkspacePrincipal(read, helper.conversationId)?.memberId).toBe(teammate.id);

    /* A teammate's own message to the helper withholds, and so does what the helper then sends. */
    writes(teammate, helper.conversationId);
    expect(await wake(helper, seatId)).toEqual({ token: false, server: false });
    expect(await wake(sibling, helper.conversationId)).toEqual({ token: false, server: false });
    writes(owner, helper.conversationId);
    expect(await wake(helper, seatId)).toEqual({ token: true, server: true });
  }));

for (const engine of ["claude", "codex"] as const) test(`a ${engine} helper under a member's seat, or a seat that cannot be read, starts without Telegram`,
  async () => withSharedOwnerRoot(engine, async ({ owner, teammate, token }) => {
    const seatId = seedSeat(), helper = await helperOf(engine, seatId), { project, workspaceId } = shareSeat(owner, teammate, seatId);
    const wake = async () => {
      const probe = deferredLaunch(engine, token, undefined, undefined, true);
      await sendToGoneHost(engine, helper, probe, { kind: "agent", role: "orchestrator", conversationId: seatId });
      return { reached: probe.evidence.reachedEngine, token: probe.evidence.tokenPresent, server: Boolean(probe.evidence.telegramDefinition) };
    };
    expect(await wake()).toEqual({ reached: true, token: true, server: true });
    const seat = { project, clientRequestId: "seat-for-member", conversationId: seatId };
    expect(beginOrchestratorSeatIntent({ ...seat, mandate: "Own it", mode: "existing",
      workspace: { memberId: teammate.id, workspaceId } }).kind).toBe("begun");
    expect(completeOrchestratorSeatIntent({ ...seat, path: null }).kind).toBe("activated");
    expect(await wake()).toEqual({ reached: true, token: false, server: false });
    /* The owner writing to the member's seat does not make it theirs. */
    admitConversationMember({ kind: "member", memberId: owner.id }, seatId);
    expect(await wake()).toEqual({ reached: true, token: false, server: false });
    damageStoredSeatRecord();
    expect(telegramWithheld(read, helper.conversationId)).toBe(true);
  }));
