import crypto from "node:crypto";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { statePath } from "@/lib/configDir";
import { createManualProject, projectStartRegistration } from "@/lib/projects/curation";
import { advanceProjectStart } from "@/lib/projects/start";
import { assertProjectStartLaunch } from "@/lib/projects/startAuthority";
import { projectStartKey } from "@/lib/projects/startContract";
import { preparePipelineRepository } from "@/lib/pipelines/initializeRepository";
import { loadPipelines } from "@/lib/pipelines/store";
import { createPipelineFromRequest, defaultPipelinePorts } from "@/lib/pipelines/engine";
import { registerPipelineTick } from "@/lib/pipelines/controllerSignal";
import { saveRoleOverrides } from "@/lib/roles/store";
import { lookupOriginalSend } from "@/lib/runtime/sendSettlement";
import { enqueueStructuredMessage } from "@/lib/runtime/structuredMessageDelivery";
import { defaultStartHost } from "@/lib/runtime/structuredSpawn";
import { projectForCwd } from "@/lib/scanner/describe";
import { canonicalProject } from "@/lib/projects/aliases";
import { loadTasks, loadTasksByIds, mutateTasks, TASKS_FILE } from "@/lib/tasks/store";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { createWorkspace, placeProject } from "@/lib/team/workspaces";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { POST as ghostPOST } from "@/app/api/orchestrator/ghost/route";
import { POST as rotatePOST } from "@/app/api/orchestrator/rotate/route";
import { POST as messagePOST } from "@/app/api/orchestrator/message/route";
import { POST as seatPOST } from "@/app/api/orchestrator/seat/route";

import { AgentRegistry, agentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { executeSpawnRequest, productionSpawnCommandDependencies } from "@/lib/agent/spawnCommand";
import { ensureOperatorSpawnCapability } from "@/lib/agent/operatorCapability";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { requireOperatorAuthority, rotationActor, setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { ORCHESTRATOR_PROMPT_VERSION, ORCHESTRATOR_SYSTEM_PROMPT } from "@/lib/orchestrator/prompt";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, failOrchestratorSeatIntent, orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { executeOrchestratorSeatRequest, productionSeatCommandDependencies, reconcileOrchestratorSeatLaunch, setSeatCommandDependenciesForTests, type SeatCommandDependencies } from "@/lib/orchestrator/seatCommand";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { setBridgeReports } from "@/lib/projects/settings";
import { readDeputies } from "@/lib/orchestrator/deputies";
import { CODEX_TOKEN_COUNT } from "@/lib/orchestrator/codexUsage.fixture";
import { setDeputyRootResolverForTests } from "@/lib/orchestrator/deputyAsker";

import { viewerMcpBindings, viewerMcpRecoverableTools, productionDomainDependencies, productionViewerControlDependencies, type ViewerControlDependencies, type ViewerMcpDomainDependencies } from "./bindings";

import { createMcpToolService, createViewerMcpServer, McpDispatchUncertainError, MemoryMcpReceiptStore, receiptKey, SqliteMcpReceiptStore } from "./server";
import { projectStartFixtureSeat } from "./projectStart.fixture";
import { withWorkspaceMcpFence } from "./workspaceFence";

/*
 * The two-axis orchestration surface: get / create / send / rotate. All four
 * are ordinary tools available to every session; designation changes flow
 * through the seat routes (durable intents, idempotent), reads come off the
 * durable stores, and nothing here rotates anything on its own.
 */

let sandbox = "";
let previousStateDir: string | undefined;
let testRegistry: AgentRegistry;

beforeEach(() => {
  previousStateDir = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-orch-tools-"));
  process.env.LLV_STATE_DIR = sandbox;
  testRegistry = new AgentRegistry(path.join(sandbox, "registry.json"));
  setAgentRegistryForTests(testRegistry);
});
afterEach(() => {
  testRegistry.close();
  setAgentRegistryForTests(null);
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const AT = "2026-07-29T00:00:00.000Z";
const SEATED_ID = "conversation_66666666-6666-4666-8666-666666666666";
type StagedRegistryEntry = Parameters<AgentRegistry["stageStructuredSpawn"]>[1];

function seatActive(project: string, conversationId: string, transcriptPath: string | null, promptVersion: number | null = null): void {
  beginOrchestratorSeatIntent({ project, mandate: "own the board", clientRequestId: "seed_0000001", mode: "spawn", promptVersion, now: AT });
  completeOrchestratorSeatIntent({ project, clientRequestId: "seed_0000001", conversationId, path: transcriptPath, now: AT });
}

for (const mode of ["engine-offline", "engine-lost", "caller-lost", "siblings", "leaf-collision", "rename-collision", "registration-refusal",
  "reuse-collision", "expired-task", "expired-before-task", "settled-task", "abandoned-membership",
  "git-before-checkpoint", "git-prepared", "git-installed", "brief-lost", "brief-unverified", "brief-expired",
  "expired-admission", "expired-registration", "expired-ambiguous", "reservation-restart", "membership-restart", "payload-restart", "active-stranded", "new", "before-task", "after-task", "deleted-task", "after-delivery", "existing", "directory-existing", "work-before-delivery-settlement", "unborn-existing", "changed-caller", "ambiguous-folder", "hostile", "parent-became-repository", "recipient-replaced", "recipient-replaced-after-claim", "recipient-replaced-before-response", "workspace-member", "codex-pre-exec", "claude-pre-exec", "seat-intent-restart", "queued-undelivered", "ordinary-worker"] as const) {
  test(`project start keeps original-key custody through the real Viewer's ${mode} path`, async () => {
    const oldHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "project-start-home-"));
    process.env.HOME = home;
    const parent = path.join(process.env.HOME, "Projects");
    fs.mkdirSync(parent, { recursive: true });
    const sourceRoot = path.join(parent, "source");
    fs.mkdirSync(sourceRoot);
    let receipts: SqliteMcpReceiptStore | undefined;
    try {
      const team = mode === "workspace-member" ? teamStore() : null;
      const principal = { memberId: "m_member", workspaceId: `w_${"c".repeat(32)}` };
      const owner = { id: "m_owner", name: "Fixture owner", role: "owner" as const, status: "active" as const,
        color: "teal" as const, telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
      if (team) {
        team.insertMember(owner);
        team.insertMember({ ...owner, id: principal.memberId, name: "Fixture member", role: "member" });
        createWorkspace(team, owner, { id: principal.workspaceId, name: "Fixture workspace", projects: [projectForCwd(sourceRoot)!] });
        team.putWorkspaceMember(principal.workspaceId, principal.memberId, "member", owner.id, AT);
      }
      const source = projectStartFixtureSeat(testRegistry, sandbox, sourceRoot, 51, process.pid, team ? principal : undefined);
      let callerConversationId = source.conversationId;
      if (mode === "ordinary-worker") {
        const sessionId = crypto.randomUUID();
        const artifactPath = path.join(sandbox, `${sessionId}.jsonl`);
        fs.writeFileSync(artifactPath, JSON.stringify({ type: "user", sessionId, cwd: sourceRoot,
          message: { role: "user", content: "Ordinary worker fixture" } }) + "\n");
        const launchProfile = emptyLaunchProfile({ cwd: sourceRoot, project: source.project, title: "Fixture worker" });
        const begun = testRegistry.beginSpawnRequest({ cwd: sourceRoot, engine: "claude", role: "builder", transport: "structured", launchProfile });
        if (begun.kind !== "created") throw new Error("ordinary worker fixture launch reservation refused");
        const entry: StagedRegistryEntry = { ...source.entry, key: { engine: "claude", sessionId }, artifactPath,
          launchProfile, status: "live", claimOwner: "fixture-worker", claimEpoch: 1 };
        expect(testRegistry.stageStructuredSpawn(begun.receipt.launchId, entry).kind).toBe("settled");
        expect(testRegistry.finalizeStructuredSpawn(begun.receipt.launchId).kind).toBe("settled");
        callerConversationId = begun.receipt.conversationId;
      }
      const targetParent = mode === "siblings" ? path.join(parent, "shared")
        : mode === "parent-became-repository" ? path.join(parent, "target-parent") : parent;
      if (mode === "parent-became-repository") fs.mkdirSync(targetParent);
      const targetRoot = path.join(targetParent, "sample");
      const preExecEngine = mode === "codex-pre-exec" ? "codex" : mode === "claude-pre-exec" ? "claude" : null;
      if (preExecEngine) saveRoleOverrides({ orchestrator: { config: preExecEngine === "codex"
        ? { engine: "codex", model: "gpt-6.1-sol", effort: "medium" }
        : { engine: "claude", model: "opus", effort: "high" } } });
      let launchCount = 0;
      let preparedExec = 0;
      let execCalls = 0;
      let seatSpawnCalls = 0;
      let mandate = "";
      let readinessCalls = 0;
      const gitRestart = mode === "git-before-checkpoint" || mode === "git-prepared" || mode === "git-installed";
      const queued = mode === "queued-undelivered" || mode === "brief-lost" || mode === "brief-unverified" || mode === "brief-expired";
      const restart = mode === "abandoned-membership" || mode === "seat-intent-restart" || mode === "reservation-restart" || mode === "membership-restart" || mode === "payload-restart";
      setSeatCommandDependenciesForTests({
        ...productionSeatCommandDependencies,
        engineReadiness: async () => {
          readinessCalls++;
          await Promise.resolve();
          if (mode === "caller-lost" && readinessCalls === 2) testRegistry.upsert({ ...source.entry, claimOwner: "replacement" });
          return mode === "engine-offline" || mode === "engine-lost" && readinessCalls > 1 ? "signed-out" : "connected";
        },
        spawn: async (body, _autonomous, admission) => {
          admission?.assertProjectStart?.();
          seatSpawnCalls += 1;
          mandate = String(body.prompt ?? "");
          const cwd = String(body.cwd);
          const engine = preExecEngine ?? (body.engine === "codex" || body.engine === "antigravity" ? body.engine : "claude");
          const launchProfile = emptyLaunchProfile({ cwd, project: String(body.project), title: "Fixture orchestrator" });
          const begun = testRegistry.beginSpawnRequest({
            cwd, engine, role: "orchestrator", clientAttemptId: String(body.clientAttemptId), transport: "structured",
            launchProfile, accountId: "fixture-account",
          });
          if (begun.kind === "created") launchCount++;
          else if (begun.kind === "replay") {
            expect(testRegistry.claimStartingStructuredSpawn(begun.receipt.launchId).claimed).toBe(true);
          } else throw new Error("fixture launch reservation refused");
          if (preExecEngine) {
            const retireWriter = () => {
              preparedExec += 1;
              testRegistry.upsert({ ...source.entry, claimOwner: "replacement-at-native-preparation" });
            };
            const spawnProcess = () => {
              execCalls += 1;
              throw new Error("fixture engine was executed");
            };
            await expect(defaultStartHost({
              engine: preExecEngine, receipt: begun.receipt, registry: testRegistry, client: {} as RuntimeHostClient,
              "prompt": "", spec: { cwd, engine: preExecEngine, command: preExecEngine, windowName: "project start", launchProfile },
              account: { engine: preExecEngine, accountId: "fixture-account", kind: "legacy", home, transcriptRoot: home, env: { NODE_ENV: "test" } },
            }, "fixture-capability", {
              codex: { readProtocolVersion: () => { retireWriter(); return "0.162.1"; }, spawnProcess },
              claude: { readAuthStatus: async () => { retireWriter(); return { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }; }, spawnProcess },
            })).rejects.toThrow("authority_changed");
          }
          return { status: 202, body: { ok: true, launchId: begun.receipt.launchId, conversationId: begun.receipt.conversationId } };
        },
      });
      let existing: ReturnType<typeof projectStartFixtureSeat> | undefined;
      let gitHead: string | undefined;
      let dirtyIndex: Buffer | undefined;
      if (team || mode === "after-delivery" || mode === "existing" || mode === "work-before-delivery-settlement" || mode === "recipient-replaced" || mode === "recipient-replaced-after-claim" || mode === "recipient-replaced-before-response" || queued) {
        fs.mkdirSync(targetRoot);
        fs.writeFileSync(path.join(targetRoot, "readme.txt"), "Existing fixture\n");
        const prepared = await preparePipelineRepository(targetRoot);
        if (!prepared.ok || !prepared.repositoryInitialization) throw new Error("fixture repository refused");
        gitHead = prepared.repositoryInitialization.commit;
        expect(createManualProject("Existing sample", targetRoot).ok).toBe(true);
        existing = projectStartFixtureSeat(testRegistry, sandbox, targetRoot, 52);
        if (team) placeProject(team, owner, existing.project, principal.workspaceId);
        if (mode === "existing") {
          fs.writeFileSync(path.join(targetRoot, "readme.txt"), "Staged fixture\n");
          execFileSync("git", ["-C", targetRoot, "add", "readme.txt"]);
          dirtyIndex = fs.readFileSync(path.join(targetRoot, ".git", "index"));
        }
        fs.writeFileSync(path.join(targetRoot, "readme.txt"), "Uncommitted fixture\n");
      }
      if (mode === "directory-existing") {
        fs.mkdirSync(targetRoot);
        fs.writeFileSync(path.join(targetRoot, "readme.txt"), "Existing directory fixture\n");
        expect(createManualProject("Existing sample", targetRoot).ok).toBe(true);
        existing = projectStartFixtureSeat(testRegistry, sandbox, targetRoot, 52);
        fs.writeFileSync(path.join(targetRoot, "readme.txt"), "Uncommitted fixture\n");
      }
      if (mode === "unborn-existing") {
        fs.mkdirSync(targetRoot);
        fs.writeFileSync(path.join(targetRoot, "readme.txt"), "Unborn fixture\n");
        execFileSync("git", ["-C", targetRoot, "init", "--initial-branch=main"], { stdio: "ignore" });
        expect(createManualProject("Unborn sample", targetRoot).ok).toBe(true);
        existing = projectStartFixtureSeat(testRegistry, sandbox, targetRoot, 52);
      }
      if (mode === "registration-refusal") fs.mkdirSync(path.join(targetRoot, ".gitignore"), { recursive: true });
      if (gitRestart || mode === "reuse-collision") {
        fs.mkdirSync(targetRoot);
        fs.writeFileSync(path.join(targetRoot, "readme.txt"), "Keep this baseline");
      }
      if (mode === "hostile") fs.symlinkSync(sourceRoot, targetRoot, "dir");
      const args = {
        clientRequestId: "fixture-project-start-key",
        operatorRequest: "Start the project and its first task.",
        target: existing ? { kind: "existing_project", project: existing.project }
          : { kind: "new_project", name: "Sample", folder: mode === "registration-refusal" || gitRestart || mode === "reuse-collision" ? { mode: "reuse", root: targetRoot }
            : mode === "parent-became-repository" || mode === "siblings" ? { mode: "create", root: targetRoot } : { mode: "by_name" } },
        task: { text: "Prepare the first implementation plan", dueAt: "2030-01-15T12:00:00Z" },
      };
      const file = statePath("mcp-receipts.sqlite");
      receipts = new SqliteMcpReceiptStore(file);
      if (mode === "recipient-replaced-after-claim" && existing) {
        const recipient = existing.entry;
        const claim = receipts.claim.bind(receipts);
        receipts.claim = (...parameters) => {
          const committed = claim(...parameters);
          if (committed.kind === "fresh") testRegistry.upsert({ ...recipient, claimOwner: "replacement-at-admission" });
          return committed;
        };
      }
      const domain: ViewerMcpDomainDependencies = {
        ...productionDomainDependencies, attentionAuthority: () => ({
          kind: "worker", conversationId: callerConversationId, role: mode === "ordinary-worker" ? "builder" : "orchestrator", evidence: "native-session",
        }),
      };
      const bindings = viewerMcpBindings(undefined, undefined, domain);
      const openService = (store: SqliteMcpReceiptStore) => {
        const service = createMcpToolService(bindings, store);
        return team ? withWorkspaceMcpFence(service, domain) : service;
      };
      let service = openService(receipts);
      const accepted = await service.callTool("start_project", args);
      if (mode === "engine-offline") {
        expect(accepted).toMatchObject({ ok: false, code: "engine_not_connected" });
        expect(receipts.lookup(receiptKey("start_project", args.clientRequestId, source.conversationId))).toBeNull();
        expect(fs.existsSync(targetRoot)).toBe(false);
        return;
      }
      if (team) {
        expect(accepted).toMatchObject({ ok: false, code: "workspace_forbidden" });
        expect(await createMcpToolService(bindings, receipts).callTool("start_project", args))
          .toMatchObject({ ok: false, code: "workspace_forbidden" });
        expect(receipts.lookup(receiptKey("start_project", args.clientRequestId, source.conversationId))).toBeNull();
        expect(launchCount).toBe(0);
        return;
      }
      if (mode === "unborn-existing") {
        expect(accepted).toMatchObject({ ok: false, code: "repository_unusable" });
        expect(launchCount).toBe(0);
        expect(fs.existsSync(path.join(targetRoot, ".git", "HEAD"))).toBe(true);
        expect(fs.readFileSync(path.join(targetRoot, "readme.txt"), "utf8")).toBe("Unborn fixture\n");
        return;
      }
      if (mode === "ordinary-worker") {
        expect(accepted).toMatchObject({ ok: false, code: "caller_forbidden" });
        expect(fs.existsSync(targetRoot)).toBe(false);
        expect(launchCount).toBe(0);
        return;
      }
      if (mode === "recipient-replaced-after-claim") {
        expect(accepted).toMatchObject({ ok: false, code: "target_changed" });
        expect(accepted).not.toHaveProperty("seat");
        expect(await service.callTool("start_project", { ...args, recoveryOnly: true })).toMatchObject({ ok: false, code: "target_changed" });
        expect(launchCount).toBe(0);
        return;
      }
      if (mode === "hostile") {
        expect(accepted).toMatchObject({ ok: false, code: "OUTSIDE_ROOTS" });
        expect(fs.lstatSync(targetRoot).isSymbolicLink()).toBe(true);
        expect(launchCount).toBe(0);
        return;
      }
      if (!accepted.ok) throw new Error(`fixture project start refused: ${accepted.code}`);
      expect(accepted).toMatchObject({ ok: true, accepted: true, state: "accepted", phase: "admission", folder: "sample" });
      expect(JSON.stringify(accepted)).not.toContain(targetRoot);
      expect(await service.callTool("start_project", { ...args, operatorRequest: "Changed request" })).toMatchObject({ ok: false, code: "idempotency_conflict" });
      const key = receiptKey("start_project", args.clientRequestId, source.conversationId);
      const recorded = receipts.lookup(key);
      if (!recorded?.binding?.projectStart) throw new Error("missing project start claim");
      if (mode === "siblings" || mode === "leaf-collision" || mode === "reuse-collision") {
        const secondRoot = mode === "siblings" ? path.join(targetParent, "second") : targetRoot;
        const second = { ...args, clientRequestId: "second-project-start", target: {
          kind: "new_project", name: "Second", folder: { mode: mode === "reuse-collision" ? "reuse" : "create", root: secondRoot },
        } };
        expect(await service.callTool("start_project", second)).toMatchObject({ accepted: true });
        await advanceProjectStart(receipts, key);
        const first = receipts.lookup(key)?.binding?.projectStart;
        expect(first?.effects.task).toBe("observed");
        const winner = fs.statSync(targetRoot).ino;
        await advanceProjectStart(receipts, receiptKey("start_project", second.clientRequestId, source.conversationId));
        const result = await service.callTool("start_project", second);
        if (mode !== "siblings") {
          if (mode === "reuse-collision") {
            expect(result).toMatchObject({ phase: "registration", cause: { code: "target_changed" },
              effects: { folder: "reused", registration: "refused" } });
            expect(fs.readFileSync(path.join(targetRoot, "readme.txt"), "utf8")).toBe("Keep this baseline");
          } else expect(result).toMatchObject({ phase: "folder", cause: { code: "DUPLICATE_PROJECT" }, effects: { folder: "refused" } });
          const corrected = { ...second, clientRequestId: "corrected-project-start",
            target: { ...second.target, name: "SECOND", folder: { mode: "create", root: path.join(parent, "other") } } };
          expect(await service.callTool("start_project", corrected)).toMatchObject({ accepted: true });
          await advanceProjectStart(receipts, receiptKey("start_project", corrected.clientRequestId, source.conversationId));
          expect(await service.callTool("start_project", corrected)).toMatchObject({ effects: { registration: "observed", task: "observed" } });
        } else {
          expect(result).toMatchObject({ project: projectForCwd(secondRoot), effects: { registration: "observed", task: "observed" } });
          if (!result.ok) throw new Error(result.code);
          expect(result.taskId).not.toBe(first?.taskId);
        }
        expect(fs.statSync(targetRoot).ino).toBe(winner);
        expect(receipts.lookup(key)?.binding?.projectStart).toEqual(first);
        expect(launchCount).toBe(2);
        for (const dir of [parent, targetParent]) expect(fs.readdirSync(dir).filter(name => name.startsWith(".delegatus-initialization-folder-"))).toEqual([]);
        return;
      }
      if (mode === "rename-collision") {
        const open = fs.openSync;
        try {
          fs.openSync = ((name, ...options) => {
            if (String(name).endsWith("/.delegatus-initialization-project-start")) {
              fs.mkdirSync(targetRoot);
              fs.writeFileSync(path.join(targetRoot, "winner"), "untouched");
            }
            return open(name, ...options);
          }) as typeof open;
          await advanceProjectStart(receipts, key);
        } finally { fs.openSync = open; }
        expect(await service.callTool("start_project", args)).toMatchObject({ cause: { code: "DUPLICATE_PROJECT" } });
        expect(fs.readFileSync(path.join(targetRoot, "winner"), "utf8")).toBe("untouched");
        expect(fs.readdirSync(parent).filter(name => name.startsWith(".delegatus-initialization-folder-"))).toEqual([]);
        return;
      }
      if (mode === "expired-admission" || mode === "expired-registration" || mode === "expired-ambiguous") {
        if (mode === "expired-registration") {
          const update = receipts.updateProjectStart.bind(receipts);
          receipts.updateProjectStart = (...args) => args[3].projectStart?.phase === "repository" ? false : update(...args);
          await advanceProjectStart(receipts, key);
        }
        receipts.close();
        receipts = new SqliteMcpReceiptStore(file);
        service = openService(receipts);
        const previous = receipts.lookup(key)!.binding!;
        const checkpoint = previous.projectStart!;
        if (mode === "expired-registration") {
          expect(checkpoint.effects.registration).toBe("observed");
          expect(await service.callTool("start_project", { ...args, recoveryOnly: true })).toMatchObject({
            project: checkpoint.originalProject, nextAction: "original-key-lookup",
          });
        }
        const expired = { ...checkpoint, deadline: 1 };
        if (mode === "expired-ambiguous") expired.effects = { ...checkpoint.effects, folder: "dispatching" };
        expect(receipts.updateProjectStart(key, recorded.digest, previous, { ...previous, projectStart: expired }, () => {})).toBe(true);
        await advanceProjectStart(receipts, key);
        expect(await service.callTool("start_project", { ...args, recoveryOnly: true })).toMatchObject({
          cause: { code: "project_start_deadline" }, nextAction: mode === "expired-ambiguous" ? "manual-check" : "retry-original-key",
        });
        expect(receipts.pendingProjectStarts(Date.now(), "", 8)).toEqual([]);
        const resumed = await service.callTool("start_project", args);
        if (mode === "expired-ambiguous") {
          expect(resumed).toMatchObject({ state: "unknown", nextAction: "manual-check" });
          expect(receipts.pendingProjectStarts(Date.now(), "", 8)).toEqual([]);
          expect(fs.existsSync(targetRoot)).toBe(false);
          return;
        }
        expect(resumed).toMatchObject({ state: "in-progress", operationId: checkpoint.operationId, effects: checkpoint.effects });
        expect(receipts.pendingProjectStarts(Date.now(), "", 8)).toEqual([key]);
        expect(receipts.lookup(key)?.binding?.projectStart?.directory).toEqual(checkpoint.directory);
      }
      if (mode === "recipient-replaced-before-response") {
        if (!existing) throw new Error("fixture recipient was unavailable");
        const recipient = existing.entry;
        let replace = false;
        let acceptedLookups = 0;
        const server = createViewerMcpServer({
          callTool: async (tool, input, context) => {
            const result = await service.callTool(tool, input, context);
            if (result.ok && result.replayed) {
              acceptedLookups += 1;
              if (replace) testRegistry.upsert({ ...recipient, claimOwner: "replacement-before-response" });
            }
            return result;
          },
        }, ["start_project"]);
        const client = new Client({ name: "viewer-test", version: "1.0.0" });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        try {
          await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
          const request = { name: "start_project", arguments: { ...args, recoveryOnly: true } };
          const current = await client.callTool(request);
          expect(current.structuredContent).toMatchObject({ ok: true, operationId: accepted.operationId, replayed: true });
          replace = true;
          const refused = await client.callTool(request);
          expect(refused.structuredContent).toMatchObject({ ok: false, code: "target_changed" });
          expect(refused.structuredContent).not.toHaveProperty("operationId");
          expect(refused.structuredContent).not.toHaveProperty("seat");
          expect(acceptedLookups).toBe(2);
          expect(receipts.lookup(key)).toEqual(recorded);
          expect(launchCount).toBe(0);
        } finally {
          await client.close();
          await server.close();
        }
        return;
      }
      if (mode === "ambiguous-folder") {
        const previous = recorded.binding;
        const checkpoint = previous.projectStart!;
        expect(receipts.updateProjectStart(key, recorded.digest, previous, { ...previous, projectStart: {
          ...checkpoint, phase: "folder", effects: { ...checkpoint.effects, folder: "dispatching" },
        } }, () => {})).toBe(true);
        fs.mkdirSync(targetRoot);
      }
      if (mode === "changed-caller") {
        testRegistry.upsert({ ...source.entry, claimOwner: "replacement-writer" });
      }
      if (mode === "parent-became-repository") {
        expect(await preparePipelineRepository(targetParent)).toMatchObject({ ok: true });
      }
      receipts.close();
      receipts = new SqliteMcpReceiptStore(file);
      const activeReceipts = receipts;
      if (!activeReceipts) throw new Error("fixture receipt store was not reopened");
      service = openService(receipts);
      const sent: string[] = [];
      let beforeWrite = 0;
      let recipient: { conversationId: string; project: string; entry: StagedRegistryEntry } | undefined = existing;
      let admittedBeforeSettlement: string | undefined;
      const admitFirstWork = async () => {
        if (!recipient || admittedBeforeSettlement) return admittedBeforeSettlement;
        const taskId = String(activeReceipts.lookup(key)?.binding?.projectStart?.taskId);
        const restoreTick = registerPipelineTick(async () => {});
        try {
          const admitted = await createPipelineFromRequest({
            task: "First task work", taskIds: [taskId], repoDir: targetRoot, src: recipient.entry.artifactPath,
            publication: "internal",
            stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, engine: "codex", access: "read-write", prompt: "Run the first task", next: null }],
          }, { ...defaultPipelinePorts(), engineReadiness: () => "connected" }, {
            creatorLineage: { srcPath: recipient.entry.artifactPath, srcConversationId: recipient.conversationId },
            creationRequest: { key: "create_pipeline:fixture-first-work-before-settlement", digest: "f".repeat(64) },
            briefer: { kind: "agent", conversationId: recipient.conversationId },
          });
          if (!admitted.pipeline) throw new Error(`pipeline admission refused first work: ${String(admitted.error)}`);
          admittedBeforeSettlement = admitted.pipeline.id;
          return admittedBeforeSettlement;
        } finally { restoreTick(); }
      };
      const runtimeClient: Pick<RuntimeHostClient, "readSession" | "command"> = {
        readSession: async () => ({
          conversationId: recipient!.conversationId, sessionKey: recipient!.entry.key, hostKind: recipient!.entry.structuredHost!.kind,
          host: "hosted", turn: "idle", provenance: "structured", revision: 1, attentionIds: [],
          recentReceipts: [], accountId: recipient!.entry.accountId, parentConversationId: null,
          flowId: null, workflowId: null, cwd: targetRoot, artifactPath: recipient!.entry.artifactPath,
          capabilities: { steer: true, structuredAttention: true }, activeTurnId: null,
        }),
        command: async (command, authorizeBeforeWrite) => {
          const { operationId } = command;
          if (!operationId) throw new Error("project start fixture expected a keyed runtime command");
          beforeWrite += 1;
          if (mode === "recipient-replaced") testRegistry.upsert({ ...existing!.entry, claimOwner: "recipient-replacement" });
          authorizeBeforeWrite?.();
          if (mode === "work-before-delivery-settlement" && operationId === projectStartKey("message", String(accepted.operationId)))
            await admitFirstWork();
          sent.push(operationId);
          const status = queued ? "queued" : "delivered";
          return { operationId, replayed: false, receipt: {
            operationId, idempotencyKey: command.idempotencyKey,
            conversationId: command.conversationId, kind: command.kind, status,
            at: AT, revision: 1,
          } };
        },
      };
      const runtime = () => runtimeClient as RuntimeHostClient;
      if (mode === "ambiguous-folder") {
        const child = Bun.spawn([process.execPath, "--eval", `
          import { AgentRegistry, setAgentRegistryForTests } from "./src/lib/agent/registry";
          import { SqliteMcpReceiptStore } from "./src/lib/mcp/server";
          import { advanceProjectStart } from "./src/lib/projects/start";
          const registry = new AgentRegistry(process.env.FIXTURE_REGISTRY!);
          setAgentRegistryForTests(registry);
          const receipts = new SqliteMcpReceiptStore(process.env.FIXTURE_RECEIPTS!);
          try { await advanceProjectStart(receipts, process.env.FIXTURE_KEY!); }
          finally { receipts.close(); registry.close(); }
        `], {
          env: { ...process.env, FIXTURE_REGISTRY: path.join(sandbox, "registry.json"), FIXTURE_RECEIPTS: file, FIXTURE_KEY: key },
          stdin: "ignore", stdout: "ignore", stderr: "pipe",
        });
        const stderr = await new Response(child.stderr).text();
        expect(await child.exited, stderr).toBe(0);
      } else if (restart || gitRestart) {
        const peer = path.join(parent, ".delegatus-initial-repository-foreign");
        if (gitRestart) {
          fs.mkdirSync(peer);
          fs.writeFileSync(path.join(peer, "keep"), "peer");
        }
        // TASKS_FILE is fixed at import, before beforeEach selects the case
        // directory. Give the restarted process the same two isolated roots.
        testRegistry.close();
        const child = Bun.spawn([process.execPath, "--eval", `
          import { AgentRegistry, setAgentRegistryForTests } from "./src/lib/agent/registry";
          import { SqliteMcpReceiptStore } from "./src/lib/mcp/server";
          import { productionSeatCommandDependencies, setSeatCommandDependenciesForTests } from "./src/lib/orchestrator/seatCommand";
          import { advanceProjectStart } from "./src/lib/projects/start";
          process.env.LLV_STATE_DIR = process.env.FIXTURE_STATE!;
          const registry = new AgentRegistry(process.env.FIXTURE_REGISTRY!);
          setAgentRegistryForTests(registry);
          import { emptyLaunchProfile } from "./src/lib/accounts/migration/contracts";
          const mode = process.env.FIXTURE_MODE;
          setSeatCommandDependenciesForTests({ ...productionSeatCommandDependencies, now: () => "2026-07-29T00:00:00Z",
            engineReadiness: async () => "connected", spawn: async body => {
            if (mode === "seat-intent-restart") process.exit(77);
            const { cwd, project, engine, clientAttemptId } = body;
            const launchProfile = emptyLaunchProfile({ cwd, project, title: "Fixture orchestrator" });
            const begun = await registry.beginSpawnRequestAsync({
              cwd, engine, role: "orchestrator", clientAttemptId, transport: "structured", launchProfile, accountId: "fixture-account",
            }, () => {
              if (mode === "reservation-restart" && registry.spawnReceiptForClientAttempt(clientAttemptId)) process.exit(77);
            });
            if (begun.kind !== "created" || mode === "reservation-restart") throw new Error("expected a fresh reservation");
            if (mode === "payload-restart") registry.queuePinnedSpawn(begun.receipt.launchId, {
              version: 1, accountId: "fixture-account", retryAt: "2030-01-15T12:00:00Z", admissionDeadlineAt: "2030-01-15T12:05:00Z",
              locale: "en", prompt: body.prompt, imageRefs: [], parentArtifactPath: null, pipelineSourceConversationId: null,
              spec: { cwd, engine, command: engine, windowName: "fixture", launchProfile },
            }, "Fixture orchestrator");
            process.exit(77);
          } });
          const receipts = new SqliteMcpReceiptStore(process.env.FIXTURE_RECEIPTS!);
          import fs from "node:fs";
          import path from "node:path";
          const save = receipts.updateProjectStart.bind(receipts);
          receipts.updateProjectStart = (...args) => {
            const start = args[3].projectStart;
            if (start.prepared && mode === "git-before-checkpoint") process.exit(77);
            const saved = save(...args);
            if (saved && start.prepared) {
              if (mode === "git-prepared") process.exit(77);
              if (mode === "git-installed") {
                const live = path.join(start.root, ".git");
                const stat = fs.lstatSync;
                fs.lstatSync = (name, ...options) => {
                  if (name === live && fs.existsSync(live)) process.exit(77);
                  return stat(name, ...options);
                };
              }
            }
            return saved;
          };
          await advanceProjectStart(receipts, process.env.FIXTURE_KEY!);
        `], { env: { ...process.env, LLV_STATE_DIR: path.dirname(TASKS_FILE), FIXTURE_STATE: sandbox, FIXTURE_MODE: mode,
          FIXTURE_REGISTRY: path.join(sandbox, "registry.json"), FIXTURE_RECEIPTS: file, FIXTURE_KEY: key },
          stdin: "ignore", stdout: "ignore", stderr: "pipe" });
        const stderr = await new Response(child.stderr).text();
        expect(await child.exited, stderr).toBe(77);
        testRegistry = new AgentRegistry(path.join(sandbox, "registry.json"));
        setAgentRegistryForTests(testRegistry);
        if (gitRestart) {
          const stopped = receipts.lookup(key)!.binding!.projectStart!;
          expect(stopped.phase).toBe("repository");
          expect(Boolean(stopped.prepared)).toBe(mode !== "git-before-checkpoint");
          const scratch = path.join(parent, stopped.scratch!.name);
          expect(fs.readFileSync(path.join(scratch, "readme.txt"), "utf8")).toBe("Keep this baseline");
          const installed = mode === "git-installed";
          expect(fs.existsSync(path.join(targetRoot, ".git"))).toBe(installed);
          if (installed) {
            const marker = path.join(targetRoot, ".git", "delegatus-initialization.json");
            const bytes = fs.readFileSync(marker);
            fs.writeFileSync(marker, "{}");
            for (const recoveryOnly of [true, false]) expect(await service.callTool("start_project", { ...args, recoveryOnly }))
              .toMatchObject({ ok: false, code: "target_changed" });
            fs.writeFileSync(marker, bytes);
          }
          expect(await service.callTool("start_project", args)).toMatchObject({
            operationId: stopped.operationId, phase: "repository", nextAction: "original-key-lookup",
            project: installed ? projectForCwd(targetRoot) : stopped.originalProject,
          });
          expect(receipts.lookup(key)!.binding!.projectStart).toEqual(stopped);
          await advanceProjectStart(receipts, key);
          expect(fs.existsSync(scratch)).toBe(false);
          expect(fs.readFileSync(path.join(peer, "keep"), "utf8")).toBe("peer");
          expect(fs.readdirSync(parent).filter(name => name.startsWith(".delegatus"))).toEqual([path.basename(peer)]);
          expect(execFileSync("git", ["-C", targetRoot, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim()).toBe("1");
          if (stopped.prepared) expect(fs.statSync(path.join(targetRoot, ".git")).ino).toBe(stopped.prepared.directory.ino);
        }
      } else if (mode === "expired-task" || mode === "expired-before-task" || mode === "settled-task"
        || mode === "before-task" || mode === "after-task" || mode === "deleted-task" || mode === "after-delivery") {
        // Lose the controller at a durable boundary. Reopen the store and
        // advance from its last successful compare-and-set.
        const update = receipts.updateProjectStart.bind(receipts);
        let stopped = false;
        receipts.updateProjectStart = (...args) => {
          const next = args[3].projectStart!;
          const before = (mode === "before-task" || mode === "expired-before-task") && next.effects.task === "dispatching";
          const after = mode === "after-delivery" ? next.messageOperationId !== null : next.taskId !== null;
          if (!after && !before) return update(...args);
          stopped = true;
          if (before) update(...args);
          return false;
        };
        await advanceProjectStart(receipts, key, existing ? runtime : undefined);
        expect(stopped).toBe(true);
        const reserved = recorded.binding.projectStart.reservedTaskId;
        expect(loadTasks().filter(row => row.id === reserved)).toHaveLength(mode === "before-task" || mode === "expired-before-task" ? 0 : 1);
        receipts.close();
        receipts = new SqliteMcpReceiptStore(file);
        service = openService(receipts);
        if (mode === "expired-task" || mode === "expired-before-task" || mode === "settled-task") {
          const previous = receipts.lookup(key)!.binding!;
          expect(previous.projectStart).toMatchObject({ taskId: null, effects: { task: "dispatching" } });
          const expired = { ...previous.projectStart!, deadline: 1 };
          if (mode === "settled-task") {
            expired.nextAt = null;
            expired.cause = { code: "project_start_deadline", retryable: false };
          }
          expect(receipts.updateProjectStart(key, recorded.digest, previous, { ...previous, projectStart: expired }, () => {})).toBe(true);
          await advanceProjectStart(receipts, key);
          const held = receipts.lookup(key);
          const missing = mode === "expired-before-task";
          expect(await service.callTool("start_project", { ...args, recoveryOnly: true })).toMatchObject({
            taskId: missing ? null : reserved, nextAction: missing ? "manual-check" : "retry-original-key",
          });
          expect(receipts.lookup(key)).toEqual(held);
          expect(launchCount).toBe(0);
          const resumed = await service.callTool("start_project", args);
          if (missing) {
            expect(resumed).toMatchObject({ taskId: null, state: "unknown", nextAction: "manual-check" });
            expect(receipts.pendingProjectStarts(Date.now(), "", 8)).toEqual([]);
            return;
          }
          expect(resumed).toMatchObject({ taskId: reserved, state: "in-progress", effects: { task: "observed" } });
          expect(receipts.pendingProjectStarts(Date.now(), "", 8)).toEqual([key]);
        }
        if (mode === "deleted-task") {
          mutateTasks(tasks => ({ tasks: tasks.filter(row => row.id !== reserved), result: undefined }));
          await advanceProjectStart(receipts, key);
          expect(loadTasksByIds(new Set([reserved]))).toEqual([]);
          expect(launchCount).toBe(0);
          expect(await service.callTool("start_project", args)).toMatchObject({
            state: "unknown", phase: "task", nextAction: "manual-check",
          });
          return;
        }
        await advanceProjectStart(receipts, key, existing ? runtime : undefined);
        expect(loadTasks().filter(row => row.id === reserved)).toHaveLength(1);
      } else {
        await advanceProjectStart(receipts, key, existing ? runtime : undefined);
      }
      let originalSeatEpoch: number | undefined;
      if (restart || mode === "active-stranded") {
        const seatBefore = orchestratorSeatFor(projectForCwd(targetRoot)!);
        originalSeatEpoch = (seatBefore.pending ?? seatBefore.active)?.seatEpoch;
        expect(originalSeatEpoch).toBeDefined();
        const seatKey = projectStartKey("seat", String(accepted.operationId));
        const reserved = testRegistry.spawnReceiptForClientAttempt(seatKey);
        if (mode === "active-stranded") {
          if (!reserved?.admissionOwner) throw new Error("expected live fixture reservation");
          await advanceProjectStart(receipts, key);
          expect(seatSpawnCalls).toBe(1);
          testRegistry.releaseSpawnActuation(reserved.launchId, reserved.admissionOwner);
          expect(testRegistry.spawnReceiptDispatchStranded(testRegistry.spawnReceipt(reserved.launchId)!)).toBe(true);
        } else {
          expect(receipts.lookup(key)?.binding?.projectStart).toMatchObject({
            effects: { seat: "dispatching" }, phase: "seat", disposition: "in-progress",
          });
          expect(receipts.lookup(key)?.binding?.projectStart?.nextAt).toBeGreaterThan(0);
          if (mode === "seat-intent-restart") expect(reserved).toBeNull();
          else {
            expect(reserved?.membershipAdmitted).toBe(mode !== "reservation-restart");
            expect(Boolean(reserved?.queuedPinnedSpawn)).toBe(mode === "payload-restart");
            launchCount++;
            mandate = reserved?.queuedPinnedSpawn?.prompt ?? "";
          }
        }
        if (mode === "membership-restart" || mode === "abandoned-membership" || mode === "reservation-restart" || mode === "seat-intent-restart") {
          const project = projectForCwd(targetRoot)!;
          const previous = receipts.lookup(key)!.binding!;
          if (mode === "abandoned-membership") {
            expect(receipts.updateProjectStart(key, recorded.digest, previous,
              { ...previous, projectStart: { ...previous.projectStart!, deadline: 1 } }, () => {})).toBe(true);
          }
          await reconcileOrchestratorSeatLaunch(project, { ...productionSeatCommandDependencies, now: () => "2026-07-29T00:03:00Z" });
          if (mode === "abandoned-membership") {
            expect(orchestratorSeatFor(project).pending).toBeNull();
            expect(testRegistry.spawnReceiptForClientAttempt(seatKey)?.state).toBe("failed");
            return;
          }
          expect(orchestratorSeatFor(project).pending?.seatEpoch).toBe(originalSeatEpoch);
          if (reserved) expect(testRegistry.spawnReceiptForClientAttempt(seatKey)?.state).toBe("starting");
        }
        await advanceProjectStart(receipts, key);
        expect(seatSpawnCalls).toBe(mode === "payload-restart" ? 0 : mode === "active-stranded" ? 2 : 1);
        if (reserved) expect(testRegistry.spawnReceiptForClientAttempt(seatKey)?.launchId).toBe(reserved.launchId);
        expect(loadTasks().filter(task => task.id === recorded.binding?.projectStart?.reservedTaskId)).toHaveLength(1);
      }
      if (!existing) expect(fs.readdirSync(path.dirname(targetRoot)).some(name => name.startsWith(`.delegatus-initialization-${String(accepted.operationId)}-`))).toBe(false);
      if (mode === "changed-caller") {
        expect(fs.existsSync(targetRoot)).toBe(false);
        expect(receipts.lookup(key)?.binding?.projectStart?.cause?.code).toBe("authority_changed");
        expect(await service.callTool("start_project", { ...args, recoveryOnly: true })).toMatchObject({ ok: false, code: "authority_changed" });
        return;
      }
      if (preExecEngine) {
        expect(launchCount).toBe(1);
        expect(preparedExec).toBe(1);
        expect(execCalls).toBe(0);
        expect(receipts.lookup(key)?.binding?.projectStart?.effects.seat).toBe("unknown");
        expect(await service.callTool("start_project", { ...args, recoveryOnly: true })).toMatchObject({ ok: false, code: "authority_changed" });
        return;
      }
      if (mode === "engine-lost" || mode === "caller-lost") {
        expect(seatSpawnCalls).toBe(0);
        expect(receipts.lookup(key)?.binding?.projectStart?.cause?.code).toBe(mode === "engine-lost" ? "engine_not_connected" : "authority_changed");
        return;
      }
      if (mode === "registration-refusal") {
        const checkpoint = recorded.binding.projectStart;
        expect(projectStartRegistration(checkpoint.originalProject, checkpoint.operationId)?.root).toBe(targetRoot);
        for (const recoveryOnly of [true, false]) {
          expect(await service.callTool("start_project", { ...args, recoveryOnly })).toMatchObject({
            project: checkpoint.originalProject, phase: "repository", cause: { code: "initialization_refused" },
            effects: { registration: "observed", repository: "refused" }, nextAction: "resolve-cause-and-use-existing-project",
          });
        }
        expect(fs.statSync(path.join(targetRoot, ".gitignore")).isDirectory()).toBe(true);
        expect(launchCount).toBe(0);
        return;
      }
      const replay = await service.callTool("start_project", { ...args, recoveryOnly: true });
      if (mode === "recipient-replaced") {
        expect(beforeWrite).toBe(1);
        expect(sent).toEqual([]);
        expect(replay).toMatchObject({ ok: false, code: "target_changed" });
        return;
      }
      if (!replay.ok) throw new Error(`fixture project start replay refused: ${replay.code}`);
      expect(replay).toMatchObject({ ok: true, replayed: true, operationId: accepted.operationId });
      if (mode === "parent-became-repository") {
        expect(replay).toMatchObject({ state: "partial", cause: { code: "PARENT_IN_REPOSITORY" }, effects: { folder: "refused", task: "not-started" } });
        expect(fs.existsSync(targetRoot)).toBe(false);
        expect(launchCount).toBe(0);
        const correctedRoot = path.join(parent, "corrected-target");
        const correctedArgs = {
          ...args, clientRequestId: "fixture-project-start-corrected-target",
          target: { kind: "new_project" as const, name: "Sample", folder: { mode: "create" as const, root: correctedRoot } },
        };
        const corrected = await service.callTool("start_project", {
          ...correctedArgs,
        });
        expect(corrected).toMatchObject({ ok: true, accepted: true });
        const correctedKey = receiptKey("start_project", correctedArgs.clientRequestId, source.conversationId);
        await advanceProjectStart(receipts, correctedKey);
        expect(fs.existsSync(correctedRoot)).toBe(true);
        expect(receipts.lookup(correctedKey)?.binding?.projectStart).toMatchObject({ effects: { folder: "observed" } });
        return;
      }
      if (mode === "ambiguous-folder") {
        expect(replay).toMatchObject({ state: "unknown", effects: { folder: "unknown" } });
        expect(fs.readdirSync(targetRoot)).toEqual([]);
        expect(launchCount).toBe(0);
        return;
      }
      if (mode === "work-before-delivery-settlement") {
        expect(replay).toMatchObject({ state: "started", arrival: "confirmed", work: { state: "admitted", pipelineIds: [admittedBeforeSettlement] } });
        expect(sent).toEqual([projectStartKey("message", String(accepted.operationId))]);
        expect(launchCount).toBe(0);
        expect(testRegistry.spawnReceiptForClientAttempt(projectStartKey("seat", String(accepted.operationId)))).toBeNull();
        return;
      }
      expect(replay).toMatchObject({
        state: "in-progress", effects: { folder: existing || gitRestart ? "reused" : "observed",
          repository: existing && mode !== "directory-existing" ? "reused" : "observed", task: "observed" },
        project: projectForCwd(targetRoot), arrival: existing && !queued ? "confirmed" : "pending",
      });
      expect(loadTasksByIds(new Set([String(replay.taskId)]))).toMatchObject([{ project: replay.project, status: "inbox" }]);
      if (queued) {
        if (mode !== "queued-undelivered") {
          const held = receipts.lookup(key)!.binding!;
          const start = held.projectStart!;
          const conversationId = existing!.conversationId;
          const clientMessageId = projectStartKey("message", start.operationId);
          const delivery = lookupOriginalSend(testRegistry.deliverySnapshotForMessageKey(conversationId, clientMessageId),
            { ...start.relay, conversationId, clientMessageId });
          if (delivery.kind !== "found" || !delivery.deliveryId) throw new Error("queued fixture has no delivery");
          const lost = mode !== "brief-unverified";
          testRegistry.recordDeliveryOutcome(delivery.deliveryId, "failed", "internal fixture detail", lost ? "lost" : "unverified");
          if (mode === "brief-expired") expect(receipts.updateProjectStart(key, recorded.digest, held,
            { ...held, projectStart: { ...start, deadline: 1 } }, () => {})).toBe(true);
          await advanceProjectStart(receipts, key, runtime);
          await advanceProjectStart(receipts, key, runtime);
          const terminal = await service.callTool("start_project", args);
          expect(terminal).toMatchObject({
            phase: "delivery", taskId: start.taskId, seat: { conversationId }, messageOperationId: clientMessageId,
            ...(lost ? { state: "partial", arrival: "lost", effects: { delivery: "failed" },
              nextAction: "resend-brief-to-existing-seat", cause: { code: "brief_delivery_lost" } }
              : { state: "unknown", arrival: "unknown", effects: { delivery: "unknown" },
                nextAction: "manual-check", cause: { code: "brief_delivery_unverified" } }),
          });
          expect(JSON.stringify(terminal)).not.toContain("internal fixture detail");
          expect(sent).toEqual([clientMessageId]);
          expect(receipts.pendingProjectStarts(Date.now(), "", 8)).toEqual([]);
        }
        expect(replay).toMatchObject({ arrival: "pending", phase: "delivery", effects: { delivery: "dispatching" } });
        expect(loadPipelines()).toEqual([]);
        expect(launchCount).toBe(0);
        return;
      }
      const launch = testRegistry.spawnReceiptForClientAttempt(projectStartKey("seat", String(accepted.operationId)));
      if (existing) {
        expect(replay.seat).toMatchObject({ conversationId: existing.conversationId, reused: true });
        expect(beforeWrite).toBe(1);
        expect(sent).toEqual([projectStartKey("message", String(accepted.operationId))]);
        expect(launchCount).toBe(0);
        expect(launch).toBeNull();
        expect(replay.project).toBe(projectForCwd(targetRoot));
        if (mode === "directory-existing") {
          const replayProject = replay.project;
          if (typeof replayProject !== "string") throw new Error("fixture replay omitted its project identity");
          const replayEffects = replay.effects;
          if (!replayEffects || typeof replayEffects !== "object" || !("repository" in replayEffects))
            throw new Error("fixture replay omitted repository effect evidence");
          const repositoryEffect = replayEffects.repository;
          if (typeof repositoryEffect !== "string") throw new Error("fixture replay repository effect was not a string");
          expect(replayProject).not.toBe(existing.project);
          expect(canonicalProject(existing.project)).toBe(replayProject);
          expect(repositoryEffect).toBe("observed");
          expect(fs.readFileSync(path.join(targetRoot, "readme.txt"), "utf8")).toBe("Uncommitted fixture\n");
        }
        expect(fs.readFileSync(path.join(targetRoot, "readme.txt"), "utf8")).toBe("Uncommitted fixture\n");
        if (dirtyIndex) expect(fs.readFileSync(path.join(targetRoot, ".git", "index")).equals(dirtyIndex)).toBe(true);
        if (gitHead) expect(fs.readFileSync(path.join(targetRoot, ".git", "refs", "heads", "main"), "utf8").trim()).toBe(gitHead);
      } else {
        if (!launch || !mandate) throw new Error("seat command did not reserve the fixture launch and mandate");
        expect(launchCount).toBe(1);
        expect(replay.launchId).toBe(launch.launchId);
        expect(fs.existsSync(path.join(targetRoot, ".git"))).toBe(true);
        expect(sent).toEqual([]);
        const sessionId = crypto.randomUUID();
        const artifactPath = path.join(sandbox, `${sessionId}.jsonl`);
        fs.writeFileSync(artifactPath, JSON.stringify(launch.engine === "codex"
          ? { type: "session_meta", payload: { id: sessionId, cwd: targetRoot } }
          : { type: "user", sessionId, cwd: targetRoot, message: { role: "user", content: mandate } }) + "\n");
        const entry: StagedRegistryEntry = { ...source.entry, key: { engine: launch.engine, sessionId }, artifactPath,
          cwd: targetRoot, launchProfile: launch.launchProfile, accountId: launch.accountId,
          structuredHost: { ...source.entry.structuredHost, kind: launch.engine === "codex" ? "codex-app-server" : "claude-broker" } };
        recipient = { conversationId: launch.conversationId, project: String(replay.project), entry };
        expect(testRegistry.stageStructuredSpawn(launch.launchId, entry).kind).toBe("settled");
        expect(testRegistry.ensureConversation(launch.engine, artifactPath, launch.accountId).id).toBe(launch.conversationId);
        const mandateOperationId = `spawn_message_${launch.launchId}`;
        const first = await enqueueStructuredMessage({ path: artifactPath, conversationId: launch.conversationId, text: mandate,
          clientMessageId: `spawn_${launch.launchId}`, operationId: mandateOperationId, launchId: launch.launchId }, {
          client: runtime, registry: () => testRegistry, enabled: () => true,
          authorizeBeforeWrite: () => assertProjectStartLaunch(launch, testRegistry),
        });
        expect(first).toMatchObject({ ok: true, outcome: "delivered" });
        expect(testRegistry.finalizeStructuredSpawn(launch.launchId).kind).toBe("settled");
        await advanceProjectStart(receipts, key, runtime);
        expect(await service.callTool("start_project", args)).toMatchObject({ state: "in-progress", phase: "work", arrival: "confirmed",
          seat: { conversationId: launch.conversationId, reused: false } });
        expect(sent).toEqual([mandateOperationId, projectStartKey("message", String(accepted.operationId))]);
      }
      if (!recipient) throw new Error("fixture destination was unavailable");
      if (restart || mode === "active-stranded") {
        expect(orchestratorSeatFor(recipient.project)).toMatchObject({ active: { seatEpoch: originalSeatEpoch, conversationId: recipient.conversationId }, pending: null });
        const recovered = await service.callTool("start_project", args);
        expect(recovered).toMatchObject({ state: "in-progress", phase: "work", arrival: "confirmed", taskId: replay.taskId, launchId: replay.launchId });
        expect(launchCount).toBe(1);
        return;
      }
      const restoreTick = registerPipelineTick(async () => {});
      let admittedPipelineId: string;
      try {
        const admitted = await createPipelineFromRequest({
          task: "First task work", taskIds: [String(replay.taskId)],
          repoDir: targetRoot, src: recipient.entry.artifactPath, publication: "internal",
          stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, engine: "codex", access: "read-write", prompt: "Run the first task", next: null }],
        }, { ...defaultPipelinePorts(), engineReadiness: () => "connected" }, {
          creatorLineage: { srcPath: recipient.entry.artifactPath, srcConversationId: recipient.conversationId },
          creationRequest: { key: "create_pipeline:fixture-receiver-work", digest: "e".repeat(64) },
          briefer: { kind: "agent", conversationId: recipient.conversationId },
        });
        if (!admitted.pipeline) throw new Error(`pipeline admission refused first work: ${String(admitted.error)}`);
        admittedPipelineId = admitted.pipeline.id;
      } finally { restoreTick(); }
      await advanceProjectStart(receipts, key);
      const final = await service.callTool("start_project", args);
      if (!final.ok) throw new Error(`fixture project start lookup refused: ${final.code}`);
      expect(final.taskId).toBe(replay.taskId);
      expect(final).toMatchObject({ state: "started", work: { state: "admitted", pipelineIds: [admittedPipelineId] } });
      expect(launchCount).toBe(existing ? 0 : 1);
    } finally {
      setSeatCommandDependenciesForTests(null);
      receipts?.close();
      if (mode === "workspace-member") resetTeamStoreForTests();
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

function controlStub(responses: Record<string, Record<string, unknown>> = {}) {
  const posts: { pathname: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const control: ViewerControlDependencies = {
    post: async (pathname, body, headers) => {
      posts.push({ pathname, body, headers: headers ?? {} });
      return responses[pathname] ?? { ok: true, outcome: "delivered", operationId: "fixture-operation" };
    },
  };
  return { posts, control };
}

/** A control plane whose DESIGNATION endpoint runs the REAL operator gate
    against exactly the headers the binding forwarded — the same check the seat
    route makes first, without reaching a real spawn.

    The rotation route is deliberately NOT on that gate (#1402): it runs the
    rotation authority contract, which admits the caller and names it, and the
    rotations it admits are recorded under that name. */
function gatedControlStub() {
  const designations: string[] = [];
  const rotations: (string | null)[] = [];
  const control: ViewerControlDependencies = {
    post: async (pathname, _body, headers) => {
      const request = { headers: new Headers(headers ?? {}) };
      if (pathname === "/api/orchestrator/rotate") {
        const actor = rotationActor(request);
        rotations.push(actor.conversationId);
        return {
          ok: true,
          conversationId: SEATED_ID,
          seat: { conversationId: SEATED_ID },
          triggeredBy: { kind: actor.kind, conversationId: actor.conversationId, seatEpoch: null },
        };
      }
      if (pathname === "/api/orchestrator/seat") {
        const operator = requireOperatorAuthority(request);
        if (!operator.ok) throw new Error(operator.error);
        designations.push(pathname);
        return { ok: true, conversationId: SEATED_ID, seat: { conversationId: SEATED_ID } };
      }
      return { ok: true, outcome: "delivered" };
    },
  };
  return { designations, rotations, control };
}

function bindingsWith(control: ViewerControlDependencies, projectHasSeat = true) {
  return viewerMcpBindings(undefined, control, {
    registrySnapshot: () => ({ conversations: {}, conversationAliases: {} }),
    callerAttribution: () => ({ kind: "gateway", conversationId: "conversation_gateway", role: null }),
    authorizedSeats: () => projectHasSeat ? [{ project: "proj-a", conversationId: SEATED_ID, path: null }] : [],
    lastCompletedCatalog: () => ({ files: [], projectCatalog: [{ project: "proj-a", displayName: "Example project", smt: 1, conversations: 0 }] }),
  } as never);
}

test("get_orchestrator with nothing designated says so and names the current default prompt version", async () => {
  const { control } = controlStub();
  await expect(bindingsWith(control, false).get_orchestrator({ clientRequestId: "get-1", project: "proj-a" }))
    .rejects.toMatchObject({ details: { code: "unknown_project", retryable: false } });
  await expect(bindingsWith(control, false).get_orchestrator({ clientRequestId: "get-1", project: "proj-a" }))
    .rejects.toThrow('no such project "proj-a"; no close matches; pass a known project key, display name or repository name');
});

/* #2146: the seat reads its project's Bridge reports switch beside the merge
   setting, on by default and in both the compact and the full answer. */
test("get_orchestrator carries the project's bridge reports setting", async () => {
  seatActive("proj-a", SEATED_ID, null);
  const { control } = controlStub();
  expect(await bindingsWith(control).get_orchestrator({ clientRequestId: "get-br-1", project: "proj-a" })).toMatchObject({ mergeOnReview: false, bridgeReports: true });
  setBridgeReports("proj-a", false, "operator");
  expect(await bindingsWith(control).get_orchestrator({ clientRequestId: "get-br-2", project: "proj-a" })).toMatchObject({ bridgeReports: false });
  expect(await bindingsWith(control).get_orchestrator({ clientRequestId: "get-br-3", project: "proj-a", full: true })).toMatchObject({ bridgeReports: false });
});

test("get_orchestrator reports health with labelled estimates and a recommendation-only rotation block", async () => {
  const transcript = path.join(sandbox, "orchestrator.jsonl");
  fs.writeFileSync(transcript, `${"x".repeat(400_000)}\n`, "utf8");
  seatActive("proj-a", SEATED_ID, transcript);

  const { control } = controlStub();
  const result = await bindingsWith(control).get_orchestrator({ clientRequestId: "get-2", project: "proj-a" }) as Record<string, unknown>;

  expect(result.designated).toBe(true);
  expect(result.conversationId).toBe(SEATED_ID);
  const health = result.health as { transcript: { bytes: number; megabytes: number }; context: { estimated: boolean; basis: string } };
  expect(health.transcript.bytes).toBe(400_001);
  expect(health.transcript.megabytes).toBeCloseTo(0.38, 1);
  /* No provider usage in that file, so the reading is labelled an estimate. */
  expect(health.context.estimated).toBe(true);
  expect(health.context.basis).toContain("ESTIMATE");
  const rotation = result.rotation as { recommended: boolean; reasons: string[]; note: string };
  expect(rotation.note).toBe((await import("@/app/api/orchestrator/seat/status/incumbent")).ROTATION_NOTE);
});

test("crossing the rotation threshold changes WORDS ONLY: prominent advisory, zero side effects", async () => {
  const transcript = path.join(sandbox, "hot-orchestrator.jsonl");
  /* Provider-reported usage far over the reference threshold (500k of 1M). */
  fs.writeFileSync(transcript, JSON.stringify({
    type: "assistant",
    message: { usage: { input_tokens: 600_000, cache_read_input_tokens: 50_000 } },
  }) + "\n", "utf8");
  const begun = agentRegistry().beginSpawnRequest({
    engine: "claude",
    cwd: sandbox,
    clientAttemptId: "seed_0000001",
    launchProfile: { model: "opus", title: "Assess orchestrator rotation health" },
  });
  seatActive("proj-a", begun.receipt.conversationId, transcript);
  const before = JSON.stringify(orchestratorSeatFor("proj-a"));

  const { posts, control } = controlStub();
  const result = await bindingsWith(control).get_orchestrator({ clientRequestId: "get-hot", project: "proj-a" }) as Record<string, unknown>;

  expect(result.seat).toMatchObject({ path: transcript });
  expect(result.engine).toBe("claude");
  expect(result.model).toBe("opus");
  const rotation = result.rotation as { level: string; advisory: string | null; reasons: string[] };
  expect(rotation.level).toBe("strongly_recommend");
  expect(rotation.advisory).toBe("STRONGLY_RECOMMEND_ROTATION");

  /* The absence of side effects, asserted rather than assumed: no control-plane
     call of any kind (no rotate, no create, no message, no interrupt), and the
     designation exactly as it was — same seat, no pending intent, no
     revocation. The incumbent was not touched in any way. */
  expect(posts).toEqual([]);
  expect(JSON.stringify(orchestratorSeatFor("proj-a"))).toBe(before);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
});

test("get_orchestrator surfaces bidirectional predecessor lineage after a replacement", async () => {
  seatActive("proj-a", "conversation_old", null);
  beginOrchestratorSeatIntent({ project: "proj-a", mandate: "v2", clientRequestId: "seed_0000002", mode: "spawn", now: AT });
  completeOrchestratorSeatIntent({ project: "proj-a", clientRequestId: "seed_0000002", conversationId: SEATED_ID, path: null, now: AT });

  const { control } = controlStub();
  const compact = await bindingsWith(control).get_orchestrator({ clientRequestId: "get-3", project: "proj-a" }) as Record<string, unknown>;
  expect(compact.predecessorConversationId).toBe("conversation_old");
  expect(compact.lineageCount).toBe(1);
  expect(compact.lineage).toBeUndefined();

  const result = await bindingsWith(control).get_orchestrator({ clientRequestId: "get-3-full", project: "proj-a", full: true }) as Record<string, unknown>;
  expect(result.predecessorConversationId).toBe("conversation_old");
  expect(result.lineage).toEqual([{
    conversationId: "conversation_old",
    seatEpoch: 1,
    revokedAt: AT,
    successorConversationId: SEATED_ID,
    /* This replacement was seeded directly on the store, so it carries no
       actor; a rotation through either surface names one (#1402). */
    triggeredBy: null,
  }]);
});

test("get and send resolve a named project alias to its canonical orchestrator seat", async () => {
  const canonical = "repo-0123456789abcdef0123456789abcdef";
  expect(persistProjectAliases([
    { source: "named-project", target: canonical, displayName: "named-project" },
  ])).toBe(true);
  seatActive(canonical, SEATED_ID, "/tmp/o.jsonl");

  const { control } = controlStub();
  const status = await bindingsWith(control).get_orchestrator({ clientRequestId: "get-alias", project: "named-project" });
  const delivery = await bindingsWith(control).send_message_to_orchestrator({
    clientRequestId: "send-alias",
    project: "named-project",
    text: "status?",
  });

  expect(status).toMatchObject({ project: canonical, designated: true, conversationId: SEATED_ID });
  expect(delivery).toMatchObject({ project: canonical, conversationId: SEATED_ID, created: false });
});

test("create_orchestrator posts the versioned approved default mandate through the seat route", async () => {
  const { posts, control } = controlStub({
    "/api/orchestrator/seat": { ok: true, conversationId: SEATED_ID, path: "/tmp/o.jsonl", seat: { conversationId: SEATED_ID }, state: "settled" },
  });
  const result = await bindingsWith(control).create_orchestrator({ clientRequestId: "create-1", project: "proj-a" });

  expect(posts).toHaveLength(1);
  expect(posts[0]!.pathname).toBe("/api/orchestrator/seat");
  expect(posts[0]!.body).toMatchObject({
    project: "proj-a",
    mandate: ORCHESTRATOR_SYSTEM_PROMPT,
    promptVersion: ORCHESTRATOR_PROMPT_VERSION,
    clientRequestId: "create-1",
  });
  expect(result).toMatchObject({ conversationId: SEATED_ID, transcriptPath: "/tmp/o.jsonl" });
});

test("create_orchestrator rejects an explicit fresh-launch model outside the engine catalog before posting", async () => {
  const { posts, control } = controlStub();

  await expect(bindingsWith(control).create_orchestrator({
    clientRequestId: "create-invalid-model",
    project: "proj-a",
    engine: "claude",
    model: "claude-fable-5",
  })).rejects.toThrow("invalid claude model id \"claude-fable-5\"; valid claude model ids: opus, fable, sonnet, claude-sonnet-5-5, haiku");

  expect(posts).toEqual([]);
});

test("create_orchestrator adopts an eligible existing conversation through the seat route", async () => {
  const { posts, control } = controlStub({
    "/api/orchestrator/seat": { ok: true, conversationId: SEATED_ID, path: "/tmp/o.jsonl", seat: { conversationId: SEATED_ID }, state: "settled" },
  });

  const result = await bindingsWith(control).create_orchestrator({
    clientRequestId: "adopt-01",
    project: "proj-a",
    conversationId: SEATED_ID,
    model: "historical-provider-model",
  });

  expect(posts).toHaveLength(1);
  expect(posts[0]!.pathname).toBe("/api/orchestrator/seat");
  expect(posts[0]!.body).toMatchObject({
    project: "proj-a",
    conversationId: SEATED_ID,
    model: "historical-provider-model",
    clientRequestId: "adopt-01",
  });
  expect(result).toMatchObject({ conversationId: SEATED_ID, transcriptPath: "/tmp/o.jsonl" });
});

test("create_orchestrator reports an accepted asynchronous launch with durable identifiers", async () => {
  const { control } = controlStub({
    "/api/orchestrator/seat": {
      ok: true,
      accepted: true,
      state: "accepted",
      conversationId: SEATED_ID,
      launchId: "launch_async",
      seat: { conversationId: SEATED_ID },
    },
  });

  const result = await bindingsWith(control).create_orchestrator({
    clientRequestId: "accepted-01",
    project: "proj-a",
  });

  expect(result).toMatchObject({
    accepted: true,
    state: "accepted",
    conversationId: SEATED_ID,
    launchId: "launch_async",
  });
});

test("send_message_to_orchestrator resolves the seat server-side and delivers with the caller's idempotency key", async () => {
  seatActive("proj-a", SEATED_ID, "/tmp/o.jsonl");
  const { posts, control } = controlStub();
  const result = await bindingsWith(control).send_message_to_orchestrator({ clientRequestId: "send-1", project: "proj-a", text: "status?" });

  expect(posts).toHaveLength(1);
  expect(posts[0]!.pathname).toBe("/api/orchestrator/message");
  /* The delivery seam resumes a dead selected conversation on this same call —
     no duplicate is ever spawned for a session that merely died. */
  expect(posts[0]!.body).toMatchObject({
    project: "proj-a",
    conversationId: SEATED_ID,
    path: "/tmp/o.jsonl",
    clientMessageId: expect.stringMatching(/^mcp_orchestrator_/),
    text: "status?",
  });
  expect(result).toMatchObject({ conversationId: SEATED_ID, created: false });
});

test("send_message_to_orchestrator refuses a project without an active seat before dispatch", async () => {
  const { posts, control } = controlStub();
  await expect(bindingsWith(control, false).send_message_to_orchestrator({ clientRequestId: "send-2", project: "proj-a", text: "kick off" }))
    .rejects.toMatchObject({ details: { code: "unknown_project", retryable: false } });
  await expect(bindingsWith(control, false).send_message_to_orchestrator({ clientRequestId: "send-2", project: "proj-a", text: "kick off" }))
    .rejects.toThrow('no such project "proj-a"; no close matches; pass a known project key, display name or repository name');
  expect(posts).toEqual([]);
});

/* ── BLOCKING 1: designation is an OPERATION contract, not self-service ──── */

const WORKER_CAPABILITY = crypto.randomBytes(32).toString("base64url");
let previousCapability: string | undefined;

function asCapabilityCaller(): void {
  previousCapability = process.env.LLV_SPAWN_CAPABILITY;
  process.env.LLV_SPAWN_CAPABILITY = WORKER_CAPABILITY;
  setCallerConversationResolverForTests((digest) =>
    digest === crypto.createHash("sha256").update(WORKER_CAPABILITY).digest("hex")
      ? "conversation_worker"
      : null);
}

function restoreCapabilityCaller(): void {
  if (previousCapability === undefined) delete process.env.LLV_SPAWN_CAPABILITY;
  else process.env.LLV_SPAWN_CAPABILITY = previousCapability;
  setCallerConversationResolverForTests(null);
}

test("a NON-OPERATOR caller cannot DESIGNATE itself or anyone: create and send's create branch are refused by the real operator gate, writing nothing", async () => {
  asCapabilityCaller();
  try {
    const { designations, control } = gatedControlStub();
    const tools = bindingsWith(control);

    /* Both designation paths run — the tools are ON the surface for this
       session (axis 1) — and both are refused by the gate that reads the
       forwarded conversation capability, before anything durable changes. */
    await expect(tools.create_orchestrator({
      clientRequestId: "create-x",
      project: "proj-a",
      conversationId: "conversation_worker",
    })).rejects.toThrow();
    await expect(tools.send_message_to_orchestrator({ clientRequestId: "send-x", project: "proj-a", text: "hi" })).rejects.toThrow();

    expect(designations).toEqual([]);
    const { active, pending } = orchestratorSeatFor("proj-a");
    expect(active).toBeNull();
    expect(pending).toBeNull();
  } finally {
    restoreCapabilityCaller();
  }
});

test("REGRESSION (#1402): the same non-operator caller ROTATES, and the rotation is attributed to it", async () => {
  asCapabilityCaller();
  try {
    const { rotations, control } = gatedControlStub();
    const result = await bindingsWith(control).rotate_orchestrator({
      clientRequestId: "rotate-x",
      project: "proj-a",
    }) as Record<string, unknown>;

    /* The tool forwarded the caller's own capability, exactly as it does for
       create — and rotation reads that name to attribute the rotation. See
       src/lib/orchestrator/rotationAuthority.test.ts for the same call carried
       end to end into the durable seat record. */
    expect(rotations).toEqual(["conversation_worker"]);
    expect(result.triggeredBy).toMatchObject({ kind: "agent", conversationId: "conversation_worker" });
  } finally {
    restoreCapabilityCaller();
  }
});

test("an operator-lane caller (no conversation capability) still designates through the same gate", async () => {
  const { designations, control } = gatedControlStub();
  const result = await bindingsWith(control).create_orchestrator({ clientRequestId: "create-y", project: "proj-a" });
  expect(designations).toEqual(["/api/orchestrator/seat"]);
  expect(result).toMatchObject({ conversationId: SEATED_ID });
});

test("the adoption target reaches the authorized seat route while prompt provenance stays server-owned", async () => {
  const { posts, control } = controlStub({
    "/api/orchestrator/seat": { ok: true, conversationId: SEATED_ID, seat: { conversationId: SEATED_ID } },
  });
  await bindingsWith(control).create_orchestrator({
    clientRequestId: "create-z",
    project: "proj-a",
    /* Route-level operator authorization decides whether this existing
       conversation can be adopted. Prompt provenance remains server-owned. */
    conversationId: "conversation_worker",
    promptVersion: 99,
  });
  expect(posts[0]!.body.conversationId).toBe("conversation_worker");
  expect(posts[0]!.body.promptVersion).toBe(ORCHESTRATOR_PROMPT_VERSION);

  await bindingsWith(control).rotate_orchestrator({
    clientRequestId: "rotate-z",
    project: "proj-a",
    conversationId: "conversation_worker",
    promptVersion: 99,
  });
  const rotate = posts.find((post) => post.pathname === "/api/orchestrator/rotate");
  expect(rotate!.body).not.toHaveProperty("conversationId");
  expect(rotate!.body).not.toHaveProperty("promptVersion");
});

/* #1452, #2030: a seat created under mandate v3 («you do not talk to the user»)
   once rotated v3 into every successor. The ROUTE now rebuilds a stale core
   from the current default and keeps the rotation history behind it
   (`seatCommand.test.ts`), so the tool names no mandate: sending the default
   from here replaced the whole mandate and dropped that history. */
test("rotate_orchestrator over a STALE seat leaves the core rebuild to the route (#1452, #2030)", async () => {
  seatActive("proj-a", SEATED_ID, null, 3);
  const { posts, control } = controlStub({ "/api/orchestrator/rotate": { ok: true } });
  await bindingsWith(control).rotate_orchestrator({ clientRequestId: "rotate-stale", project: "proj-a" });
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body).not.toHaveProperty("mandate");
  expect(posts[0]!.body).not.toHaveProperty("keepIncumbentMandate");
});

test("rotate_orchestrator with closeStuckIntent posts only the close to the rotate route and rotates nothing", async () => {
  seatActive("proj-a", SEATED_ID, null, ORCHESTRATOR_PROMPT_VERSION);
  const { posts, control } = controlStub({ "/api/orchestrator/rotate": { ok: true, closed: true, seat: { seatEpoch: 4 } } });
  const closeStuckIntent = { clientRequestId: "seat-autorotate-held", seatEpoch: 4, reason: "Its launch was never sent." };
  const result = await bindingsWith(control).rotate_orchestrator({ clientRequestId: "close-stuck", project: "proj-a", closeStuckIntent,
    mandate: "not part of a close" }) as Record<string, unknown>;
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ pathname: "/api/orchestrator/rotate", body: { project: "proj-a", closeStuckIntent } });
  expect(posts[0]!.body).not.toHaveProperty("mandate");
  expect(posts[0]!.body).not.toHaveProperty("clientRequestId");
  expect(result).toMatchObject({ project: "proj-a", closed: true, replayed: false, seat: { seatEpoch: 4 } });
});

test("rotate_orchestrator over a current seat leaves default selection to the route (#1452)", async () => {
  seatActive("proj-a", SEATED_ID, null, ORCHESTRATOR_PROMPT_VERSION);
  const { posts, control } = controlStub({ "/api/orchestrator/rotate": { ok: true } });
  await bindingsWith(control).rotate_orchestrator({ clientRequestId: "rotate-current", project: "proj-a" });
  expect(posts[0]!.body).not.toHaveProperty("mandate");
});

test("rotate_orchestrator over bespoke rules leaves default selection to the route (#1452)", async () => {
  seatActive("proj-a", SEATED_ID, null, null);
  const { posts, control } = controlStub({ "/api/orchestrator/rotate": { ok: true } });
  await bindingsWith(control).rotate_orchestrator({ clientRequestId: "rotate-bespoke", project: "proj-a" });
  expect(posts[0]!.body).not.toHaveProperty("mandate");
});

test("rotate_orchestrator forwards the ignored legacy keep flag and explicit mandate text (#1452)", async () => {
  seatActive("proj-a", SEATED_ID, null, 3);
  const { posts, control } = controlStub({ "/api/orchestrator/rotate": { ok: true } });
  await bindingsWith(control).rotate_orchestrator({ clientRequestId: "rotate-keep", project: "proj-a", keepIncumbentMandate: true });
  expect(posts[0]!.body).not.toHaveProperty("mandate");
  expect(posts[0]!.body.keepIncumbentMandate).toBe(true);

  await bindingsWith(control).rotate_orchestrator({ clientRequestId: "rotate-named", project: "proj-a", mandate: "run it my way" });
  expect(posts[1]!.body.mandate).toBe("run it my way");
});

test("rotate_orchestrator forwards the requested effort to the rotation route so it reaches the successor spawn", async () => {
  const { posts, control } = controlStub({ "/api/orchestrator/rotate": { ok: true } });
  await bindingsWith(control).rotate_orchestrator({
    clientRequestId: "rotate-effort",
    project: "proj-a",
    effort: "medium",
  });
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body.effort).toBe("medium");
});

test("rotate_orchestrator relays to the rotation route and reports the lineage it produced", async () => {
  const { posts, control } = controlStub({
    "/api/orchestrator/rotate": {
      ok: true,
      conversationId: SEATED_ID,
      seat: { conversationId: SEATED_ID },
      rotatedFrom: { conversationId: "conversation_old", seatEpoch: 1 },
    },
  });
  const result = await bindingsWith(control).rotate_orchestrator({
    clientRequestId: "rotate-1",
    project: "proj-a",
    handoffNotes: "prioritize reviews",
  });

  expect(posts).toHaveLength(1);
  expect(posts[0]!.pathname).toBe("/api/orchestrator/rotate");
  expect(posts[0]!.body).toMatchObject({ project: "proj-a", handoffNotes: "prioritize reviews", clientRequestId: "rotate-1" });
  expect(result).toMatchObject({ rotatedFrom: { conversationId: "conversation_old" } });
});

function projectService(control: ViewerControlDependencies, projects = [
  { project: "project-a", displayName: "Example project" },
], overrides: Partial<ViewerMcpDomainDependencies> = {}) {
  const domain = {
    registrySnapshot: () => ({ conversations: { conversation_caller: { id: "conversation_caller", projectOwnership: { project: "caller-project" }, generations: [], continuityPaths: [] } }, conversationAliases: {} }),
    callerAttribution: () => ({ kind: "agent", role: "orchestrator", conversationId: "conversation_caller" }),
    attentionAuthority: () => ({ kind: "worker", conversationId: "conversation_caller" }),
    authorizedSeats: () => [
      { project: "caller-project", conversationId: "conversation_caller", path: null },
      ...projects.map((project) => ({ project: project.project, conversationId: `conversation_${project.project}`, path: null })),
    ],
    lastCompletedCatalog: () => ({ files: [], projectCatalog: projects.map(project => ({ ...project, smt: 1, conversations: 1 })) }),
    ...overrides,
  } as unknown as ViewerMcpDomainDependencies;
  const receipts = new MemoryMcpReceiptStore();
  return { receipts, service: createMcpToolService(viewerMcpBindings(undefined, control, domain), receipts, undefined, { recovery: viewerMcpRecoverableTools(domain) }) };
}

test("a seat caller sends to the seat named by the project's display name", async () => {
  seatActive("project-a", SEATED_ID, null);
  const { posts, control } = controlStub();
  const { service } = projectService(control);
  const result = await service.callTool("send_message_to_orchestrator", { clientRequestId: "display-send", project: "Example project", text: "status?" });
  expect(result).toMatchObject({ ok: true, project: "project-a", conversationId: SEATED_ID, created: false });
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body).toMatchObject({ project: "project-a", conversationId: SEATED_ID });
  expect(orchestratorSeatFor("Example project").active).toBeNull();
});

for (const changedName of ["renamed", "ambiguous"] as const) {
  for (const uncertain of [false, true]) {
    test(`original-key orchestrator send recovery survives a ${changedName === "renamed" ? "renamed" : "newly ambiguous"} display name with ${uncertain ? "uncertain" : "settled"} admission`, async () => {
      seatActive("project-a", SEATED_ID, null);
      const projects = [{ project: "project-a", displayName: "Example project" }];
      let posts = 0;
      const { service, receipts } = projectService({ post: async () => {
        posts++;
        if (uncertain) throw new McpDispatchUncertainError("response lost");
        return { ok: true, outcome: "delivered", operationId: "fixture-operation" };
      } }, projects);
      let claims = 0;
      const claim = receipts.claim.bind(receipts);
      receipts.claim = (...args) => { claims++; return claim(...args); };
      const args = { clientRequestId: "name-recovery", project: "Example project", text: "status?" };
      const original = await service.callTool("send_message_to_orchestrator", args);
      expect(original).toMatchObject(uncertain ? { ok: false, code: "outcome_unknown" } : { ok: true });
      if (changedName === "renamed") projects[0]!.displayName = "Renamed project";
      else projects.push({ project: "project-b", displayName: "Example project" });
      for (const recoveryOnly of [false, true]) {
        expect(await service.callTool("send_message_to_orchestrator", { ...args, recoveryOnly })).toMatchObject(
          uncertain ? { ok: false, code: "outcome_unknown", details: { nextAction: "original-key-lookup" } } : { ok: true, replayed: true, conversationId: SEATED_ID },
        );
      }
      expect(await service.callTool("send_message_to_orchestrator", { ...args, text: "changed" })).toMatchObject({ ok: false, code: "idempotency_conflict" });
      expect(posts).toBe(1);
      expect(claims).toBe(1);
    });
  }
}

test("renamed-project receipt recovery still refuses a different authenticated relay sender", async () => {
  seatActive("project-a", SEATED_ID, null);
  const projects = [{ project: "project-a", displayName: "Example project" }];
  let caller = "conversation_caller";
  const { posts, control } = controlStub();
  const { service } = projectService(control, projects, {
    callerAttribution: () => ({ kind: "gateway", conversationId: caller, role: null }),
    attentionAuthority: () => ({ kind: "worker", conversationId: caller, role: null }),
  });
  const args = { clientRequestId: "renamed-ownership", project: "Example project", text: "status?" };
  expect((await service.callTool("send_message_to_orchestrator", args)).ok).toBe(true);
  projects[0]!.displayName = "Renamed project";
  caller = "conversation_other";
  expect(await service.callTool("send_message_to_orchestrator", args)).toMatchObject({ ok: false, code: "recovery_not_permitted" });
  expect(posts).toHaveLength(1);
});

test("receiptless original-key lookup retains uncertainty after the project name changes", async () => {
  seatActive("project-a", SEATED_ID, null);
  const projects = [{ project: "project-a", displayName: "Example project" }];
  const { posts, control } = controlStub();
  const { service, receipts } = projectService(control, projects);
  const args = { clientRequestId: "receiptless-name-recovery", project: "Example project", text: "status?" };
  projects[0]!.displayName = "Renamed project";
  expect(await service.callTool("send_message_to_orchestrator", { ...args, recoveryOnly: true })).toMatchObject({
    ok: false, code: "outcome_unknown", details: { outcome: "unknown", nextAction: "original-key-lookup" },
  });
  expect(receipts.lookup(`send_message_to_orchestrator:${args.clientRequestId}`)).toBeNull();
  expect(posts).toEqual([]);
  projects[0]!.displayName = "Example project";
  expect((await service.callTool("send_message_to_orchestrator", args)).ok).toBe(true);
  expect(posts).toHaveLength(1);
});

for (const tool of ["create_orchestrator", "rotate_orchestrator", "ask_orchestrator_in_parallel"] as const) {
  for (const changedName of ["renamed", "ambiguous"] as const) {
    for (const uncertain of [false, true]) test(`recorded ${uncertain ? "uncertain" : "settled"} ${tool} replays after its display name becomes ${changedName}`, async () => {
      const projects = [{ project: "project-a", displayName: "Example project" }];
      const { posts, control } = controlStub();
      const { service } = projectService({ post: async (...args) => {
        const result = await control.post(...args);
        if (uncertain) throw new McpDispatchUncertainError("response lost");
        return result;
      } }, projects);
      const args = { clientRequestId: "wrapped-name-recovery", project: "Example project", text: "status?" };
      const original = await service.callTool(tool, args);
      expect(original).toMatchObject(uncertain ? { ok: false, details: { outcome: "unknown", nextAction: "original-key-lookup" } } : { ok: true });
      if (changedName === "renamed") projects[0]!.displayName = "Renamed project";
      else projects.push({ project: "project-b", displayName: "Example project" });
      if (tool === "rotate_orchestrator" && uncertain) {
        // An unsettled rotation asks the Viewer again, under the canonical
        // project and key of the first call, whatever the name means now.
        expect(await service.callTool(tool, args)).toEqual(original);
        expect(posts.map(post => post.body)).toEqual([
          { project: "project-a", clientRequestId: args.clientRequestId },
          { project: "project-a", clientRequestId: args.clientRequestId },
        ]);
        expect(await service.callTool(tool, { ...args, text: "changed" })).toMatchObject({ ok: false, code: "idempotency_conflict" });
        expect(posts).toHaveLength(2);
        return;
      }
      expect(await service.callTool(tool, args)).toEqual({ ...original, replayed: true });
      expect(await service.callTool(tool, { ...args, text: "changed" })).toMatchObject({ ok: false, code: "idempotency_conflict" });
      expect(posts).toHaveLength(1);
    });
  }
}


test("unknown orchestrator project is refused before claiming or dispatching", async () => {
  const { posts, control } = controlStub();
  const { service, receipts } = projectService(control);
  const result = await service.callTool("send_message_to_orchestrator", { clientRequestId: "unknown-send", project: "Missing project", text: "status?" });
  expect(result).toMatchObject({ ok: false, code: "unknown_project", details: { outcome: "not-executed", nextAction: "new-request-permitted" } });
  expect(result.error).toContain('no such project "Missing project"');
  expect(result.error).toContain("project key");
  expect(posts).toEqual([]);
  expect(receipts.lookup("send_message_to_orchestrator:unknown-send")).toBeNull();
  expect(orchestratorSeatFor("Missing project").pending).toBeNull();
});

test("ambiguous orchestrator display name names candidates and claims nothing", async () => {
  const { posts, control } = controlStub();
  const { service, receipts } = projectService(control, [
    { project: "project-a", displayName: "Example project" },
    { project: "project-b", displayName: "Example project" },
  ]);
  const result = await service.callTool("send_message_to_orchestrator", { clientRequestId: "ambiguous-send", project: "Example project", text: "status?" });
  expect(result).toMatchObject({ ok: false, code: "ambiguous_project", details: { outcome: "not-executed", candidates: ["project-a", "project-b"] } });
  expect(result.error).toContain("Example project (project-a), Example project (project-b)");
  expect(posts).toEqual([]);
  expect(receipts.lookup("send_message_to_orchestrator:ambiguous-send")).toBeNull();
});

test("get_orchestrator resolves a display name and explicitly refuses an unknown project", async () => {
  seatActive("project-a", SEATED_ID, null);
  const { posts, control } = controlStub();
  const { service } = projectService(control);
  expect(await service.callTool("get_orchestrator", { project: "Example project" })).toMatchObject({ ok: true, project: "project-a", designated: true, conversationId: SEATED_ID });
  const unknown = await service.callTool("get_orchestrator", { project: "Missing project" });
  expect(unknown).toMatchObject({ ok: false, code: "unknown_project" });
  expect(unknown).not.toHaveProperty("designated");
  expect(unknown).not.toHaveProperty("seat");
  expect(posts).toEqual([]);
});

test("server 403 on seat creation retains its cause and closes the send as not executed", async () => {
  asCapabilityCaller();
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    posts.push(new URL(request.url).pathname);
    return seatPOST(request as never);
  } });
  const previousUrl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  try {
    const { service } = projectService(productionViewerControlDependencies());
    const args = { clientRequestId: "refused-create", project: "Example project", text: "status?" };
    const result = await service.callTool("send_message_to_orchestrator", args);
    expect(result).toMatchObject({ ok: false, error: "this is an operator-only action; an agent may not perform it, whatever role it holds", details: { status: 403, admission: "refused", outcome: "not-executed", nextAction: "new-request-permitted" } });
    expect(await service.callTool("send_message_to_orchestrator", args)).toMatchObject({ ...result, replayed: true });
    expect(posts).toEqual(["/api/orchestrator/seat"]);
    expect(orchestratorSeatFor("Example project").active).toBeNull();
  } finally {
    if (previousUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previousUrl;
    await server.stop(true);
    restoreCapabilityCaller();
  }
});


test("all orchestrator project inputs share resolution and refuse unknown or ambiguous names before posting", async () => {
  const { posts, control } = controlStub();
  const { service, receipts } = projectService(control);
  for (const tool of ["create_orchestrator", "rotate_orchestrator", "ask_orchestrator_in_parallel", "seat_tick_settings"] as const) {
    const known = await service.callTool(tool, { clientRequestId: `known-${tool}`, project: "Example project", text: "check progress" });
    expect(known.ok).toBe(true);
    if (tool === "seat_tick_settings") expect(known).toMatchObject({ project: "project-a" });
    else expect(posts.at(-1)!.body.project).toBe("project-a");
    const count = posts.length;
    expect(await service.callTool(tool, { clientRequestId: `unknown-${tool}`, project: "Missing project", text: "check progress" })).toMatchObject({ ok: false, code: "unknown_project", details: { outcome: "not-executed" } });
    const ambiguousFixture = projectService(control, [
      { project: "project-a", displayName: "Example project" },
      { project: "project-b", displayName: "Example project" },
    ]);
    expect(await ambiguousFixture.service.callTool(tool, { clientRequestId: `ambiguous-${tool}`, project: "Example project", text: "check progress" })).toMatchObject({ ok: false, code: "ambiguous_project" });
    expect(posts).toHaveLength(count);
    expect(receipts.lookup(`${tool}:unknown-${tool}`)).toBeNull();
    expect(ambiguousFixture.receipts.lookup(`${tool}:ambiguous-${tool}`)).toBeNull();
  }
});

test("get_orchestrator on an unknown project returns a refusal with no designation fields", async () => {
  const { control } = controlStub();
  const { service } = projectService(control);
  const result = await service.callTool("get_orchestrator", { project: "Missing project" });
  expect(result).toMatchObject({ ok: false, code: "unknown_project", details: { outcome: "not-executed" } });
  expect(result).not.toHaveProperty("designated");
  expect(result).not.toHaveProperty("seat");
});

test("display names shared by aliases of one key resolve to one seat", async () => {
  persistProjectAliases([{ source: "older-key", target: "project-a", displayName: "Example project" }]);
  seatActive("project-a", SEATED_ID, null);
  const { control } = controlStub();
  const { service } = projectService(control, [
    { project: "older-key", displayName: "Example project" },
    { project: "project-a", displayName: "Example project" },
  ]);
  expect(await service.callTool("get_orchestrator", { project: "Example project" })).toMatchObject({ ok: true, project: "project-a", designated: true });
});


test("orchestrator creation, rotation and parallel asks preserve definite server refusals", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return Response.json({ error: "orchestrator request is invalid", code: "invalid_orchestrator_request", admission: "refused" }, { status: 422 });
  } });
  const previousUrl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  try {
    const { service } = projectService(productionViewerControlDependencies());
    for (const tool of ["create_orchestrator", "rotate_orchestrator", "ask_orchestrator_in_parallel"] as const) {
      expect(await service.callTool(tool, { clientRequestId: `refused-${tool}`, project: "Example project", text: "status?" })).toMatchObject({
        ok: false, error: "orchestrator request is invalid", details: { status: 422, code: "invalid_orchestrator_request", outcome: "not-executed", nextAction: "new-request-permitted" },
      });
    }
  } finally {
    if (previousUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previousUrl;
    await server.stop(true);
  }
});

for (const pendingReplay of [false, true]) test(`real nested spawn validation ${pendingReplay ? "retains uncertainty for a pending replay" : "refuses orchestrator creation before launch admission"}`, async () => {
  const replies: { status: number; body: Record<string, unknown> }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const reply = await executeOrchestratorSeatRequest(await request.json(), {
      ...productionSeatCommandDependencies,
      resolveProject: project => ({ project, displayName: project }),
      engineReadiness: () => "connected",
      spawn: async (body) => {
        const response = await executeSpawnRequest({ headers: new Headers({ host: "127.0.0.1", [VIEWER_SPAWN_CAPABILITY_HEADER]: ensureOperatorSpawnCapability() }), json: async () => body } as unknown as NextRequest, {
          ...productionSpawnCommandDependencies, registry: () => testRegistry, engineReadiness: () => "connected",
        });
        return { status: response.status, body: await response.json() };
      },
    });
    replies.push(reply);
    return Response.json(reply.body, { status: reply.status });
  } });
  const previousUrl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  try {
    const { service } = projectService(productionViewerControlDependencies());
    const args = { clientRequestId: "nested-validator-refused", project: "Example project", cwd: path.join(sandbox, "missing-directory") };
    if (pendingReplay) beginOrchestratorSeatIntent({ project: "project-a", mandate: "own the board", clientRequestId: args.clientRequestId, mode: "spawn", engine: "claude", model: "opus", telegramGrant: false, now: AT });
    const result = await service.callTool("create_orchestrator", args);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ status: 400, body: { error: expect.stringContaining("directory does not exist") } });
    expect(testRegistry.spawnReceiptForClientAttempt(args.clientRequestId)).toBeNull();
    expect(result).toMatchObject(pendingReplay ? {
      ok: false, code: "outcome_unknown", retryable: false,
      details: { status: 400, outcome: "unknown", nextAction: "original-key-lookup" },
    } : {
      ok: false, error: expect.stringContaining("directory does not exist"), retryable: false,
      details: { status: 400, admission: "refused", outcome: "not-executed", nextAction: "new-request-permitted" },
    });
    expect(await service.callTool("create_orchestrator", args)).toEqual({ ...result, replayed: true });
    expect(replies).toHaveLength(1);
  } finally {
    if (previousUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previousUrl;
    await server.stop(true);
  }
});

for (const probe of [
  { tool: "ask_orchestrator_in_parallel", gateway: false, status: 403, code: "asker_refused", cause: "only the operator or the voice gateway" },
  { tool: "ask_orchestrator_in_parallel", gateway: true, status: 404, code: "seat_not_found", cause: "no orchestrator seat is active" },
  { tool: "create_orchestrator", gateway: false, operator: true, status: 400, code: "orchestrator_refused", cause: "conversationId is invalid", conversationId: "invalid" },
  { tool: "rotate_orchestrator", gateway: false, status: 409, code: "no_incumbent", cause: "no orchestrator is designated" },
] as const) {
  test(`real ${probe.tool} ${probe.status} refusal is not executed with its original cause`, async () => {
    asCapabilityCaller();
    if ("operator" in probe) {
      delete process.env.LLV_SPAWN_CAPABILITY;
      persistProjectAliases([{ source: "project-a", target: "dir-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", displayName: "Example project" }]);
    }
    setDeputyRootResolverForTests(() => probe.gateway ? "conversation_worker" : "conversation_root");
    let posts = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      posts++;
      const handler = new URL(request.url).pathname.endsWith("/ghost") ? ghostPOST
        : new URL(request.url).pathname.endsWith("/rotate") ? rotatePOST : seatPOST;
      return handler(new NextRequest(request));
    } });
    const previousUrl = process.env.LLV_VIEWER_CONTROL_URL;
    process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
    try {
      const { service } = projectService(productionViewerControlDependencies());
      const args = { clientRequestId: `real-refused-${probe.status}`, project: "Example project", text: "status?", ...("conversationId" in probe ? { conversationId: probe.conversationId } : {}) };
      const result = await service.callTool(probe.tool, args);
      expect(result).toMatchObject({
        ok: false, code: probe.code, error: expect.stringContaining(probe.cause), retryable: false,
        details: { status: probe.status, admission: "refused", outcome: "not-executed", nextAction: "new-request-permitted" },
      });
      expect(posts).toBe(1);
      expect(orchestratorSeatFor("project-a")).toEqual({ active: null, pending: null, history: [] });
      expect(readDeputies()).toEqual([]);
    } finally {
      if (previousUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
      else process.env.LLV_VIEWER_CONTROL_URL = previousUrl;
      await server.stop(true);
      setDeputyRootResolverForTests(null);
      restoreCapabilityCaller();
    }
  });
}

for (const [name, handler] of [["seat", seatPOST], ["rotate", rotatePOST], ["ghost", ghostPOST], ["message", messagePOST]] as const) {
  for (const malformed of [false, true]) {
    test(`real ${name} route marks ${malformed ? "invalid JSON" : "cross-origin"} before admission`, async () => {
      const response = await handler(new NextRequest(`http://127.0.0.1/api/orchestrator/${name}`, {
        method: "POST", headers: { host: "127.0.0.1", ...(malformed ? { cookie: `llv_operator=${soloBrowserSession()}` } : { origin: "https://example.com" }) },
        body: "{",
      }));
      expect(response.status).toBe(malformed ? 400 : 403);
      expect(await response.json()).toMatchObject({ admission: "refused", error: malformed ? "invalid JSON" : "forbidden: cross-origin request" });
      expect(orchestratorSeatFor("project-a")).toMatchObject({ active: null, pending: null });
      expect(readDeputies()).toEqual([]);
    });
  }
}

for (const tool of ["create_orchestrator", "send_message_to_orchestrator"] as const) {
  test(`${tool} never permits a new request after an admitted spawn loses activation`, async () => {
    let admitted = 0;
    const deps: SeatCommandDependencies = {
      resolveProject: project => ({ project, displayName: project }),
      spawn: async (body) => {
        admitted++;
        failOrchestratorSeatIntent("project-a", String(body.clientAttemptId), "superseded", AT);
        beginOrchestratorSeatIntent({ project: "project-a", mandate: "new designation", clientRequestId: "newer-designation", mode: "spawn", now: AT });
        return { status: 202, body: { ok: true, conversationId: SEATED_ID, launchId: "fixture-launch" } };
      },
      deliver: async () => { throw new Error("unexpected delivery"); },
      conversationTarget: () => null,
      summarizeHandoffs: async () => ({ kind: "fallback", reason: "unavailable" }),
      launchSettlement: () => ({ kind: "unknown" }),
      stampRegistryIdentity: () => { throw new Error("unexpected activation"); },
      runtimeIdentity: () => ({ engine: null, model: null }),
      resolvedConversation: () => null,
      projectRoot: () => sandbox,
      now: () => AT,
    };
    const replies: { status: number; body: Record<string, unknown> }[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const reply = await executeOrchestratorSeatRequest(await request.json(), deps);
      replies.push(reply);
      return Response.json(reply.body, { status: reply.status });
    } });
    const previousUrl = process.env.LLV_VIEWER_CONTROL_URL;
    process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
    try {
      const { service } = projectService(productionViewerControlDependencies());
      const args = { clientRequestId: `superseded-${tool}`, project: "Example project", text: "status?" };
      const result = await service.callTool(tool, args);
      expect(admitted).toBe(1);
      expect(replies).toEqual([{ status: 409, body: { error: "seat intent was superseded by a newer designation" } }]);
      expect(result).toMatchObject({ ok: false, retryable: false, details: { outcome: "unknown", nextAction: "original-key-lookup" } });
      const replay = await service.callTool(tool, args);
      expect(replay).toMatchObject({ ok: false, retryable: false, details: { outcome: "unknown", nextAction: "original-key-lookup" } });
      expect(admitted).toBe(1);
    } finally {
      if (previousUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
      else process.env.LLV_VIEWER_CONTROL_URL = previousUrl;
      await server.stop(true);
    }
  });
}

test("bridge directives resolve explicit display names and aliases while keeping omitted-project routing", async () => {
  persistProjectAliases([{ source: "older-key", target: "project-a", displayName: "Example project" }]);
  const { posts, control } = controlStub();
  const { service } = projectService(control, undefined, {
    callerProject: () => "project-a",
    authorizedSeats: () => [{ project: "project-a", conversationId: SEATED_ID, path: null }],
  });
  for (const project of ["project-a", "Example project", "older-key", undefined]) {
    const result = await service.callTool("bridge_directive", { clientRequestId: `directive-${posts.length}`, project, rootTurnId: "turn_fixture", utterance: posts.length, instruction: "check progress" });
    expect(result).toMatchObject({ ok: true });
    expect(posts.at(-1)!.body).toMatchObject({ conversationId: SEATED_ID });
  }
  expect(posts).toHaveLength(4);
});

test("unknown and ambiguous bridge projects refuse before receipt access or delivery", async () => {
  const { posts, control } = controlStub();
  const { service, receipts } = projectService(control, [
    { project: "project-a", displayName: "Example project" },
    { project: "project-b", displayName: "Example project" },
  ]);
  for (const [project, code] of [["Missing project", "unknown_project"], ["Example project", "ambiguous_project"]]) {
    const key = `directive-${code}`;
    const result = await service.callTool("bridge_directive", { clientRequestId: key, project, rootTurnId: "turn_fixture", utterance: 0, instruction: "check progress" });
    expect(result).toMatchObject({ ok: false, code, details: { outcome: "not-executed", nextAction: "new-request-permitted" } });
    if (code === "ambiguous_project") expect(result).toMatchObject({ details: { candidates: ["project-a", "project-b"] } });
    expect(receipts.lookup(`bridge_directive:${key}`)).toBeNull();
  }
  expect(posts).toEqual([]);
});

test("a relay refusal's failed condition reaches the tool's answer, and a malformed one does not", async () => {
  let reason: unknown = "recipient_seat_changed";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    return new URL(request.url).pathname === "/api/orchestrator/seat"
      ? Response.json({ ok: true, seat: { conversationId: SEATED_ID } })
      : Response.json({ error: "orchestrator_relay_refused", code: "orchestrator_relay_refused", reason, admission: "refused" }, { status: 409 });
  } });
  const previousUrl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  try {
    const { service } = projectService(productionViewerControlDependencies());
    const named = await service.callTool("send_message_to_orchestrator", { clientRequestId: "refused-with-reason", project: "Example project", text: "status?" });
    expect(named).toMatchObject({ ok: false, code: "orchestrator_relay_refused", details: { status: 409, reason: "recipient_seat_changed" } });
    reason = "Free text is not a reason";
    const unnamed = await service.callTool("send_message_to_orchestrator", { clientRequestId: "refused-with-text", project: "Example project", text: "status?" });
    expect(unnamed).toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
    expect((unnamed as { details?: { reason?: unknown } }).details?.reason).toBeUndefined();
  } finally {
    if (previousUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previousUrl;
    await server.stop(true);
  }
});

test("a definite message refusal after seat creation preserves both the cause and created recipient", async () => {
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const pathname = new URL(request.url).pathname;
    posts.push(pathname);
    return pathname === "/api/orchestrator/seat"
      ? Response.json({ ok: true, seat: { conversationId: SEATED_ID } })
      : Response.json({ error: "the recipient cannot accept this relay", code: "orchestrator_relay_refused", admission: "refused" }, { status: 403 });
  } });
  const previousUrl = process.env.LLV_VIEWER_CONTROL_URL;
  process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
  try {
    const { service, receipts } = projectService(productionViewerControlDependencies());
    const args = { clientRequestId: "created-then-refused", project: "Example project", text: "status?" };
    const result = await service.callTool("send_message_to_orchestrator", args);
    expect(result).toMatchObject({
      ok: false, code: "orchestrator_relay_refused", error: "the recipient cannot accept this relay", retryable: false,
      details: { status: 403, code: "orchestrator_relay_refused", outcome: "settled", messageOutcome: "not-executed", created: true, conversationId: SEATED_ID },
    });
    expect(result).toMatchObject({ details: { nextAction: "follow-disposition" } });
    expect(receipts.lookup("send_message_to_orchestrator:created-then-refused")).toMatchObject({ stage: "settled", binding: { target: { identity: SEATED_ID } } });
    expect(await service.callTool("send_message_to_orchestrator", args)).toMatchObject({ ...result, replayed: true });
    expect(posts).toEqual(["/api/orchestrator/seat", "/api/orchestrator/message"]);
  } finally {
    if (previousUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = previousUrl;
    await server.stop(true);
  }
});

test("transport uncertainty after creation keeps the bound recipient and original-key recovery", async () => {
  const posts: string[] = [];
  const control: ViewerControlDependencies = { post: async (pathname) => {
    posts.push(pathname);
    if (pathname === "/api/orchestrator/seat") return { ok: true, seat: { conversationId: SEATED_ID } };
    throw new McpDispatchUncertainError("the connection reset after the message request was sent");
  } };
  const { service, receipts } = projectService(control);
  const args = { clientRequestId: "created-then-uncertain", project: "Example project", text: "status?" };
  expect(await service.callTool("send_message_to_orchestrator", args)).toMatchObject({
    ok: false, code: "outcome_unknown", retryable: false,
    details: { outcome: "unknown", nextAction: "original-key-lookup" },
  });
  expect(receipts.lookup("send_message_to_orchestrator:created-then-uncertain")).toMatchObject({ stage: "dispatching", binding: { target: { identity: SEATED_ID } } });
  expect(await service.callTool("send_message_to_orchestrator", args)).toMatchObject({ ok: false, code: "outcome_unknown", details: { nextAction: "original-key-lookup" } });
  expect(posts).toEqual(["/api/orchestrator/seat", "/api/orchestrator/message"]);
});

test("MCP advice uses only fresh context with native boundaries and runtime windows", async () => {
  const transcript = path.join(sandbox, "fresh-context.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: "x".repeat(9 * 1024 * 1024) } }) + "\n");
  fs.appendFileSync(transcript, [
    { type: "assistant", message: { usage: { input_tokens: 980_000 } } },
    { type: "system", subtype: "compact_boundary", compactMetadata: { postTokens: 1_249 } },
    { type: "system", subtype: "compact_boundary" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const begun = testRegistry.beginSpawnRequest({ engine: "claude", cwd: sandbox, clientAttemptId: "seed_0000001", launchProfile: { model: "opus[1m]", title: "Fresh context" } });
  seatActive("proj-a", begun.receipt.conversationId, transcript);
  const before = JSON.stringify(orchestratorSeatFor("proj-a"));
  const { posts, control } = controlStub();
  const read = async () => await bindingsWith(control).get_orchestrator({ clientRequestId: crypto.randomUUID(), project: "proj-a" }) as {
    health: { transcript: { compactionCount: number }; context: { tokens: number | null; limit: number; estimated: boolean } };
    rotation: { level: string; causes: unknown[] };
  };
  const stale = await read();
  expect(stale.health.context).toMatchObject({ tokens: null, estimated: true });
  expect(stale.health.transcript.compactionCount).toBe(2);
  expect(stale.rotation).toMatchObject({ level: "none", causes: [] });
  for (const capacity of [200_000, 1_000_000]) for (const percent of [49, 50, 51]) {
    fs.appendFileSync(transcript, JSON.stringify({ type: "assistant", message: { context_window: capacity, usage: { input_tokens: capacity * percent / 100 } } }) + "\n");
    const fresh = await read();
    expect(fresh.health.context).toMatchObject({ tokens: capacity * percent / 100, limit: capacity, estimated: false });
    expect(fresh.health.transcript.compactionCount).toBe(2);
    expect(fresh.rotation.level).toBe(percent < 50 ? "none" : "strongly_recommend");
  }
  expect(posts).toEqual([]);
  expect(JSON.stringify(orchestratorSeatFor("proj-a"))).toBe(before);
});

test("get_orchestrator reports the Codex provider context total with cached input counted once", async () => {
  const transcript = path.join(sandbox, "codex-context.jsonl");
  fs.writeFileSync(transcript, JSON.stringify(CODEX_TOKEN_COUNT) + "\n");
  const conversation = testRegistry.ensureConversation("codex", transcript, null);
  seatActive("proj-a", conversation.id, transcript);
  const { control, posts } = controlStub();
  const body = await bindingsWith(control).get_orchestrator({ clientRequestId: "get-codex-context", project: "proj-a" });
  expect(body).toMatchObject({ health: { context: { tokens: 106_380, limit: 475_000, percent: 22, estimated: false } } });
  const { defaultSeatTickSources } = await import("../monitor/seatTickSources");
  expect(defaultSeatTickSources().seatContextUsage!(conversation.id)).toMatchObject({
    engine: "codex", tokens: 106_380, windowTokens: 475_000, estimated: false,
  });
  expect(posts).toEqual([]);
});

test("Codex native compactions are informational even with fresh runtime capacity", async () => {
  const transcript = path.join(sandbox, "codex-context.jsonl");
  const usage = { type: "event_msg", payload: { type: "token_count", info: { model_context_window: 200_000, last_token_usage: { input_tokens: 150_000 } } } };
  fs.writeFileSync(transcript, [usage,
    { type: "response_item", payload: { type: "ContextCompaction", id: "compact-a" } },
    { type: "response_item", payload: { type: "ContextCompaction", id: "compact-b" } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const begun = testRegistry.beginSpawnRequest({ engine: "codex", cwd: sandbox, clientAttemptId: "seed_0000001", launchProfile: { model: "gpt-6.1-sol", title: "Read native compactions" } });
  seatActive("proj-a", begun.receipt.conversationId, transcript);
  const { control, posts } = controlStub();
  const read = () => bindingsWith(control).get_orchestrator({ clientRequestId: crypto.randomUUID(), project: "proj-a" });
  expect(await read()).toMatchObject({ health: { transcript: { compactionCount: 2 }, context: { tokens: null, estimated: true } }, rotation: { level: "none", threshold: null } });
  fs.appendFileSync(transcript, JSON.stringify(usage) + "\n");
  expect(await read()).toMatchObject({ health: { transcript: { compactionCount: 2 }, context: { tokens: 150_000, limit: 200_000, percent: 75, estimated: false } }, rotation: { level: "none", threshold: null, thresholdUnknown: true } });
  expect(posts).toEqual([]);
});

test.each([
  { model: "sonnet-4-5", runtimeWindow: null, beta: null, limit: null, percent: null, level: "none" },
  { model: "sonnet-4-5[1m]", runtimeWindow: null, beta: null, limit: 1_000_000, percent: 24, level: "none" },
  { model: "sonnet-4-5", runtimeWindow: null, beta: "context-1m-2025-08-07", limit: 1_000_000, percent: 24, level: "none" },
  { model: "sonnet-4-5[1m]", runtimeWindow: 200_000, beta: null, limit: 200_000, percent: 100, level: "strongly_recommend" },
])("MCP validates registry overflow after runtime and launch mode resolution: %j", async ({ model, runtimeWindow, beta, limit, percent, level }) => {
  const transcript = path.join(sandbox, "registry-overflow.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({ type: "assistant", message: {
    model: "claude-sonnet-4-5", usage: { input_tokens: 240_000 }, context_window: runtimeWindow, beta,
  } }) + "\n");
  const begun = testRegistry.beginSpawnRequest({ engine: "claude", cwd: sandbox, clientAttemptId: "seed_0000001", launchProfile: { model, title: "Registry capacity" } });
  seatActive("proj-a", begun.receipt.conversationId, transcript);
  const snapshot = JSON.stringify(orchestratorSeatFor("proj-a"));
  const { control, posts } = controlStub();
  const body = await bindingsWith(control).get_orchestrator({ clientRequestId: crypto.randomUUID(), project: "proj-a" }) as {
    health: { context: unknown }; rotation: unknown;
  };
  expect(body.health.context).toMatchObject({ tokens: 240_000, limit, percent, estimated: false });
  expect(body.rotation).toMatchObject({ level, thresholdUnknown: limit === null });
  if (limit === null) expect(body.rotation).toMatchObject({ recommended: false, threshold: null, causes: [], reasons: [] });
  expect(posts).toEqual([]);
  expect(JSON.stringify(orchestratorSeatFor("proj-a"))).toBe(snapshot);
});


test("owner relay admits orchestrator messages only while its recorded run and switch are live", async () => {
  const { procBackend } = await import("@/lib/proc");
  const { writeRelayFile, externalRelayFile } = await import("@/lib/externalRelay/store");
  seatActive("proj-a", SEATED_ID, "seat.jsonl");
  const { control, posts } = controlStub();
  const caller = "conversation_relay_owner";
  const domain = {
    registrySnapshot: () => ({ conversations: {}, conversationAliases: {} }),
    callerAttribution: () => ({ kind: "agent", conversationId: caller, role: null }),
    attentionAuthority: () => ({ kind: "worker", conversationId: caller, role: null }),
    authorizedSeats: () => [],
    lastCompletedCatalog: () => ({ files: [], projectCatalog: [{ project: "proj-a", displayName: "Example project", smt: 1, conversations: 0 }] }),
  } as never;
  const service = createMcpToolService(viewerMcpBindings(undefined, control, domain), new MemoryMcpReceiptStore(), undefined, { recovery: viewerMcpRecoverableTools(domain) });
  let sequence = 0;
  const send = () => service.callTool("send_message_to_orchestrator", { clientRequestId: `owner-send-${++sequence}`, project: "proj-a", text: "Start the requested work" });
  const run = { requestId: "owner_request", relayId: "relay", targetId: "target", conversationId: caller,
    ownerPid: process.pid, ownerIdentity: procBackend.processIdentity(process.pid), childPid: null, childIdentity: null,
    ownerTurn: { request: { text: "Hand this request to the seat", requestText: null } } };
  const store = { v: 1, relays: [{ id: "relay", paused: false, owner: { namespace: "telegram", id: "101" }, targets: [{ id: "target", enabled: true, ownerTier: true, project: null }] }] };
  const ledger = (runs: unknown[]) => writeRelayFile(externalRelayFile("runs"), { v: 1, runs });
  writeRelayFile(externalRelayFile("relays"), store);
  ledger([]);
  expect(await send()).toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
  ledger([run]);
  expect(await send()).toMatchObject({ ok: true });
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body).toMatchObject({ conversationId: SEATED_ID, origin: { kind: "agent", role: "agent", conversationId: caller } });
  store.relays[0]!.targets[0]!.ownerTier = false;
  writeRelayFile(externalRelayFile("relays"), store);
  expect(await send()).toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
  store.relays[0]!.targets[0]!.ownerTier = true;
  writeRelayFile(externalRelayFile("relays"), store);
  ledger([{ ...run, conversationId: "conversation_someone_else" }]);
  expect(await send()).toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
  ledger([{ ...run, ownerIdentity: "stale" }]);
  expect(await send()).toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
  ledger([]);
  expect(await send()).toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
  expect(posts).toHaveLength(1);
});


test.each(["create_orchestrator", "rotate_orchestrator"] as const)("tier roundtrip: %s forwards tier and legacy fast", async tool => {
  const { TOOL_INPUT_SCHEMAS } = await import("./server");
  for (const speed of [{ serviceTier: "ultrafast" }, { fast: false }, { fast: true, serviceTier: "priority" }]) {
    const { control, posts } = controlStub();
    const input = TOOL_INPUT_SCHEMAS[tool].parse({ project: "proj-a", clientRequestId: `tier-${tool}`, engine: "codex", model: "gpt-6.1-sol", ...speed });
    await bindingsWith(control)[tool](input);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toMatchObject(speed);
  }
});

test("get_orchestrator follows the serving transcript after account migration without rewriting the seat", async () => {
  const original = path.join(sandbox, "account-a", "native-a.jsonl");
  const current = path.join(sandbox, "account-b", "native-b.jsonl");
  const conversation = testRegistry.ensureConversation("claude", original, "account-a");
  seatActive("proj-a", conversation.id, original);
  const receipt = {
    operationId: "seat-migration", nativeId: "native-b", path: current,
    continuityPaths: [], historyHash: "history-native-b",
    host: { kind: "claude-fork" as const, identity: "native-b", epoch: 1, verifiedAt: AT },
  };
  testRegistry.setConversationMigration(conversation.id, {
    intentId: "move-seat", phase: "verifying", targetId: "account-b", revision: 1,
    error: null, operationId: receipt.operationId, providerReceipt: receipt, updatedAt: AT,
  });
  testRegistry.commitSuccessor(conversation.id, {
    id: receipt.nativeId, path: current, accountId: "account-b",
  }, 1, receipt.operationId, receipt);

  const bindings = bindingsWith(controlStub().control);
  for (const full of [false, true]) {
    expect(await bindings.get_orchestrator({ project: "proj-a", full })).toMatchObject({
      seat: { path: current }, transcriptPath: current, runtime: { accountId: "account-b" },
    });
  }
  expect(orchestratorSeatFor("proj-a").active?.path).toBe(original);
});

test("tier roundtrip: get_orchestrator distinguishes native tier from persisted profile", async () => {
  const transcript = path.join(sandbox, "tier-readback.jsonl");
  fs.writeFileSync(transcript, "{}\n");
  const conversation = testRegistry.ensureConversation("codex", transcript, "account-a");
  testRegistry.updateConversationLaunchProfile(conversation.id, { model: "gpt-6.1-sol", effort: "high", fast: true, serviceTier: "priority" });
  seatActive("proj-a", conversation.id, transcript);
  const { control } = controlStub();
  const read = () => bindingsWith(control).get_orchestrator({ project: "proj-a" });
  expect(await read()).toMatchObject({ runtime: { accountId: "account-a", serviceTier: "priority", serviceTierSource: "profile" } });
  fs.appendFileSync(transcript, JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { service_tier: "ultrafast" } } }) + "\n");
  expect(await read()).toMatchObject({ runtime: { accountId: "account-a", serviceTier: "ultrafast", serviceTierSource: "native" } });
});
