import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { NextRequest } from "next/server";

import { installSpawnCapabilityResolver, internalServiceClaim } from "@/lib/agent/callerClaims";
import { agentRegistry, closeAgentRegistryForTests } from "@/lib/agent/registry";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { seatDeploymentsFor } from "@/lib/orchestrator/seatDeployments";
import { POST as deploymentPost } from "@/app/api/runtime/deployments/route";
import { resolveTrackedCommitPrefix } from "@/lib/runtime/canonicalRevision";
import { ViewerDeploymentCoordinator } from "@/runtime-host/deployment";
import { FakeDeploymentAdapter } from "@/runtime-host/fixtures/fakeDeploymentAdapter";
import { RuntimeJournal } from "@/runtime-host/journal";
import { setDeploymentRuntimeForTests } from "@/lib/runtime/deploymentRuntime";
import { productionDeps, setSelfUpdateServiceForTests } from "@/lib/selfUpdate/instance";
import { SelfUpdateService } from "@/lib/selfUpdate/service";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { teamGate } from "@/lib/team/gate";
import { claimInstall } from "@/lib/team/members";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { productionViewerControlDependencies, viewerMcpBindings, viewerMcpToolPolicy } from "./bindings";
import { handleMcpHttpRequest, setMcpHttpDependenciesForTests } from "./http";
import { createMcpToolService, SqliteMcpReceiptStore } from "./server";

const remote = "https://fixture.invalid/fixture/viewer.git";
const project = projectIdentityFromRemote(remote, process.cwd())!.project;
const state = process.env.LLV_STATE_DIR!;
const controlKey = "C".repeat(43);
const accessKey = "e3".repeat(16);
const grantedBy = { kind: "seat", conversationId: "conversation_fixture_seat" } as const;

afterAll(() => {
  installSpawnCapabilityResolver(null);
  closeAgentRegistryForTests();
  resetTeamStoreForTests();
});

test("the real stdio deploy command admits and attributes only a live grant for the approved SHA", async () => {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "operator-spawn-capability"), controlKey, { mode: 0o600 });
  claimInstall(teamStore(), "Fixture owner", { surface: "desktop", browser: "chrome" });
  const cwd = path.join(process.env.HOME!, "fixture-repository");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  git("init", "-q", "--initial-branch=main");
  git("remote", "add", "origin", remote);
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ version: "1.0.0" }));
  git("add", ".");
  git("commit", "-q", "-m", "Serving release");
  const installed = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "Verified release");
  const sha = git("rev-parse", "HEAD");
  const collision = sha.slice(0, 12) + (sha.endsWith("b") ? "c" : "b").repeat(28);
  const registry = agentRegistry();
  installSpawnCapabilityResolver(digest => registry.conversationIdForSpawnCapabilityDigest(digest));
  const controlRequests: Array<{ mcp: boolean; agentHeader: boolean }> = [];
  const journal = new RuntimeJournal(path.join(state, "grant-deployments.sqlite"));
  const adapter = new FakeDeploymentAdapter();
  const build = Promise.withResolvers<void>();
  adapter.buildGate = build.promise;
  let history = sha;
  adapter.resolveRevision = async prefix => resolveTrackedCommitPrefix(history, prefix);
  const coordinator = new ViewerDeploymentCoordinator(journal, adapter, { pid: 10, startIdentity: "10:1" });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const bearerAuthenticated = request.headers.get("authorization") === `Bearer ${accessKey}`;
    const denied = teamGate(new NextRequest(request), { bearerAuthenticated });
    if (denied) return denied;
    if (!bearerAuthenticated) return Response.json({ code: "member_required" }, { status: 401 });
    const pathname = new URL(request.url).pathname;
    if (pathname === "/api/mcp") return handleMcpHttpRequest(new NextRequest(request));
    const service = internalServiceClaim(request, { readOnly: true });
    controlRequests.push({ mcp: service.claim === "valid" && service.service === "mcp",
      agentHeader: request.headers.has("x-llv-spawn-capability") });
    if (pathname === "/api/runtime/deployments/capabilities/v1" && request.method === "GET") {
      return Response.json({ capability: "viewer-deployments", version: 1, admissionFence: true });
    }
    if (pathname === "/api/runtime/deployments" && request.method === "POST") {
      return deploymentPost(new NextRequest(request));
    }
    return new Response(null, { status: 404 });
  } });

  const env = {
    LLV_VIEWER_CANONICAL_REMOTE: remote,
    LLV_VIEWER_CONTROL_URL: server.url.origin,
    LLV_VIEWER_CONTROL_TOKEN: accessKey,
    LLV_RUNTIME_HOST_SOCKET: path.join(state, "fixture.sock"),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  setSelfUpdateServiceForTests(new SelfUpdateService({ ...productionDeps(),
    mode: async () => ({ mode: "managed", record: null, reason: null }),
    prepareCheckRepo: async () => cwd,
    check: async () => ({ ok: true, installed: { sha: installed, short: installed.slice(0, 7), version: "1.0.0", date: "" },
      available: { sha, short: sha.slice(0, 7), version: "1.0.0", date: "" }, relation: "behind", ahead: 0, behind: 1, delta: null }),
    releaseTarget: () => ({ revision: installed }),
    web: { pid: process.pid, port: null, startedAt: new Date().toISOString(), revision: installed },
    hostHealth: async () => ({ pid: 10, startIdentity: "10:1", hostEpoch: 1, generation: { revision: installed } }),
    green: { read: async () => ({ state: "green" }), readArtifact: async () => ({ state: "green" }) },
    findDeploymentByIdempotencyKey: async key => journal.viewerDeploymentByIdempotencyKey(key),
    readDeployment: async id => journal.viewerDeployment(id),
    latestDeployments: undefined,
  }));
  setDeploymentRuntimeForTests(async (request, authorize) => {
    authorize?.();
    return coordinator.requestViewerDeployment(request);
  });
  const receipts = new SqliteMcpReceiptStore(path.join(state, "fixture-mcp.sqlite"));
  const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies()), receipts, viewerMcpToolPolicy());
  setMcpHttpDependenciesForTests({
    service: async () => service,
    conversationForCapability: capability => registry.conversationIdForSpawnCapabilityDigest(createHash("sha256").update(capability).digest("hex")),
  });

  const secrets = [controlKey, accessKey];
  const cases = [
    { name: "granted", success: true },
    { name: "joining", success: true },
    { name: "update-panel", success: true, updatePanel: true },
    { name: "update-panel-wrong-revision", reason: "revision", revision: "b".repeat(40), updatePanel: true },
    { name: "collision", code: "deploy_revision_refused", history: sha + "\n" + collision },
    { name: "other-match", code: "deploy_revision_refused", history: collision },
    { name: "wrong-revision", reason: "revision", revision: "b".repeat(40) },
    { name: "builder", code: "deploy_caller_not_designated", role: "builder", ungranted: true },
    { name: "foreign", reason: "absent", ungranted: true, foreign: true },
    { name: "exited", reason: "retired", exited: true },
    { name: "stopped", reason: "retired", stopped: true },
    { name: "dead-process", reason: "retired", deadProcess: true },
    { name: "expired", reason: "expired", expired: true },
    { name: "successor", reason: "absent", successor: true },
  ] as const;
  const run = async (name: string, capability: string, revision = sha) => {
    secrets.push(capability);
    const args = [path.join(import.meta.dir, "entry.ts")];
    const transport = new StdioClientTransport({
      command: process.execPath, args, stderr: "pipe",
      env: {
        PATH: process.env.PATH!, NODE_ENV: "test",
        HOME: process.env.HOME!, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME!, TMPDIR: process.env.TMPDIR!,
        LLV_STATE_DIR: state, LLV_VIEWER_CONTROL_URL: server.url.origin, LLV_VIEWER_CANONICAL_REMOTE: remote,
        LLV_VIEWER_CONTROL_TOKEN: accessKey, LLV_SPAWN_CAPABILITY: capability,
      },
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const client = new Client({ name: "fixture-deploy-client", version: "1.0.0" });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: "deploy_exact_sha", arguments: { revision, clientRequestId: name } });
      expect(secrets.every(secret => !JSON.stringify(result).includes(secret))).toBe(true);
      return result.structuredContent;
    } finally {
      await client.close();
      expect(secrets.every(secret => !(JSON.stringify(args) + stderr).includes(secret))).toBe(true);
    }
  };

  try {
    for (const scenario of cases) {
      const capability = createHash("sha256").update(scenario.name).digest("base64url");
      const launcher = "updatePanel" in scenario ? { kind: "update-panel", updateId: "failed-deployment" } as const : grantedBy;
      const begun = beginLegacySpawnFixture(registry, {
        engine: "codex", cwd, role: "role" in scenario ? scenario.role : "deployer",
        clientAttemptId: `grant-${scenario.name}`,
        explicitProject: "foreign" in scenario ? "repo-11111111111111111111111111111111" : project,
        origin: { kind: "operator" }, spawnCapabilityDigest: createHash("sha256").update(capability).digest("hex"),
        deployGrant: "ungranted" in scenario ? null : { project, revision: sha, grantedBy: launcher },
      });
      if (begun.kind !== "created") throw new Error("expected a fresh receipt");
      const { launchId, conversationId } = begun.receipt;
      if ("exited" in scenario) registry["mutate"](file => {
        file.receipts[launchId]!.hostExit = {
          process: { pid: 42, startIdentity: "fixture-start" }, stop: null, exit: { at: begun.receipt.createdAt, code: 0, signal: null },
        };
      });
      if ("stopped" in scenario || "successor" in scenario) {
        const key = { engine: "codex", sessionId: `fixture-${scenario.name}` } as const;
        expect(registry.settleSpawn(launchId, {
          key, artifactPath: path.join(cwd, `${key.sessionId}.jsonl`), cwd, accountId: "fixture",
          host: null, status: "live", claimEpoch: 0, claimOwner: null, pendingAction: null,
        }).kind).toBe("settled");
        if ("stopped" in scenario) {
          expect(registry.terminateStructuredHost(key)).toBe(true);
          expect(registry.spawnReceipt(launchId)?.hostExit).toBeUndefined();
        }
      }
      if ("deadProcess" in scenario) {
        const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
        try {
          const identity = captureProcessIdentity(child.pid);
          const key = { engine: "codex", sessionId: "fixture-dead-process" } as const;
          expect(registry.settleSpawn(launchId, {
            key, artifactPath: path.join(cwd, `${key.sessionId}.jsonl`), cwd, accountId: "fixture",
            host: null, status: "live", claimEpoch: 0, claimOwner: null, pendingAction: null,
            hostExitProcess: identity,
          }).kind).toBe("settled");
          child.kill();
          await child.exited;
          expect(processIdentityStatus(identity)).toBe("dead");
          expect(registry.spawnReceipt(launchId)?.hostExit).toBeUndefined();
        } finally {
          if (child.exitCode === null) { child.kill(); await child.exited; }
        }
      }
      if ("expired" in scenario) registry["mutate"](file => {
        const receipt = file.receipts[launchId]!;
        receipt.createdAt = "2026-01-01T00:00:00.000Z";
        receipt.deployGrant = { project, revision: sha, grantedBy,
          issuedAt: receipt.createdAt, expiresAt: "2026-01-01T06:00:00.000Z" };
      });
      history = "history" in scenario ? scenario.history : sha;
      let callerCapability = capability;
      if ("successor" in scenario) {
        callerCapability = createHash("sha256").update("replacement").digest("base64url");
        const successor = beginLegacySpawnFixture(registry, {
          engine: "codex", cwd, role: "deployer", origin: { kind: "successor" },
          conversationId, purpose: "resume-successor", deployGrant: { project, revision: sha, grantedBy },
          spawnCapabilityDigest: createHash("sha256").update(callerCapability).digest("hex"),
        });
        expect(successor).toMatchObject({ kind: "created", receipt: { deployGrant: null } });
        await expect(run("old-capability", capability)).rejects.toThrow("spawn capability verification failed");
      }
      const result = await run(scenario.name, callerCapability, "revision" in scenario ? scenario.revision : sha.slice(0, 12));
      if ("success" in scenario) {
        const row = journal.viewerDeploymentByIdempotencyKey(scenario.name);
        expect(row).toMatchObject({ requestedRevision: sha.slice(0, 12), revision: sha });
        expect(result).toMatchObject({ ok: true, state: "accepted", deploymentId: row!.deploymentId, wakeOnSettle: false });
        expect(seatDeploymentsFor(conversationId, launchId)).toMatchObject([{ conversationId, launchId, grantedBy: launcher, revision: sha }]);
        expect(seatDeploymentsFor(conversationId)).toEqual([]);
        expect((await run(scenario.name, callerCapability, sha.slice(0, 12)))).toMatchObject({ ok: true, replayed: true, wakeOnSettle: false });
        if (scenario.name === "joining") {
          expect(await run("granted", callerCapability, sha.slice(0, 12))).toMatchObject({
            ok: false, error: "deployment request key is already attributed to another request",
          });
        }
        expect(adapter.calls.filter(call => call.startsWith("build:"))).toHaveLength(1);
      } else {
        expect(result).toMatchObject({ ok: false, code: "code" in scenario ? scenario.code : "deploy_grant_refused",
          ...("reason" in scenario ? { details: { reason: scenario.reason } } : {}) });
        expect(journal.viewerDeploymentByIdempotencyKey(scenario.name)).toBeNull();
      }
    }
    expect(controlRequests).toEqual(Array.from({ length: 10 }, () => ({ mcp: true, agentHeader: false })));
  } finally {
    build.resolve();
    const admitted = journal.viewerDeploymentByIdempotencyKey("granted");
    if (admitted) await coordinator.waitForDeployment(admitted.deploymentId);
    journal.close();
    server.stop(true);
    setMcpHttpDependenciesForTests(null);
    setDeploymentRuntimeForTests(null);
    setSelfUpdateServiceForTests(null);
    receipts.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}, 60_000);
