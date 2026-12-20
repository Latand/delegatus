import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import { internalServiceHeaders } from "@/lib/agent/operatorAuthority";
import { ensureOperatorSpawnCapability } from "@/lib/agent/operatorCapability";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { projectForCwd } from "@/lib/scanner/describe";
import type { Member } from "@/lib/team/contract";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { memberWorkspacePrincipal, type WorkspacePrincipal } from "@/lib/team/workspacePrincipal";
import { createWorkspace, placeProject } from "@/lib/team/workspaces";

import { defaultModelFor } from "./models";
import { AgentRegistry } from "./registry";
import { beginLegacySpawnFixture } from "./registryTestFixtures";
import { admittedSpawnCwd, admittedSpawnProject, executeSpawnRequest, type SpawnCommandDependencies } from "./spawnCommand";

/**
 * The workspace binding a seat launch records, through the real spawn
 * admission and the in-process request the seat command sends. The seat command
 * has already decided the binding, and admission records exactly that decision:
 * none, or a member with the marker that says the fence came from a message.
 */

const AT = "2026-11-11T08:00:00.000Z";
const W = `w_${"e".repeat(32)}`;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-workspace-spawn-"));
const ENV = { LLV_STATE_DIR: path.join(sandbox, "state"), LLV_SPAWN_TRANSPORT: "structured", LLV_RUNTIME_HOST_SOCKET: path.join(sandbox, "fixture.sock"),
  LLV_STRUCTURED_HOSTS: "1", LLV_RUNTIME_EVENTS: "1", NEXT_PUBLIC_RUNTIME_UI: "1" };
const previous = Object.fromEntries(Object.keys(ENV).map(name => [name, process.env[name]]));
Object.assign(process.env, ENV);
resetTeamStoreForTests();
afterAll(() => {
  registry.close();
  resetTeamStoreForTests();
  for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const cwd = path.join(sandbox, "repo");
fs.mkdirSync(cwd, { recursive: true });
const registry = new AgentRegistry(path.join(sandbox, "registry.json"), undefined, undefined, { sqliteMode: "off" });
const store = teamStore();
const person = (id: string, role: Member["role"]): Member => {
  const row: Member = { id, name: id, role, status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
  store.insertMember(row);
  return row;
};
const owner = person("m_owner", "owner");
const member = person("m_member", "member");
createWorkspace(store, owner, { id: W, name: "Alpha", projects: [projectForCwd(cwd)!] });
store.putWorkspaceMember(W, member.id, "member", owner.id, AT);
const scope: WorkspacePrincipal = { memberId: member.id, workspaceId: W };

test("literal and expanded home cwd resolve to the same admitted launch project", () => {
  const literal = admittedSpawnCwd("~");
  const expanded = admittedSpawnCwd(os.homedir());
  expect(literal).toBe(expanded);
  expect(projectForCwd(literal)).toBe(projectForCwd(expanded));
  expect(admittedSpawnProject("~")).toBe(projectForCwd(literal));
  expect(admittedSpawnProject(os.homedir())).toBe(projectForCwd(expanded));
});

/** The transcript of a settled conversation a member last wrote to. */
function fencedParent(): string {
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, role: "orchestrator", origin: { kind: "operator" }, launchProfile: { mcpServers: ["viewer"] } });
  if (begun.kind !== "created") throw new Error("parent reservation failed");
  const sessionId = crypto.randomUUID();
  const artifactPath = path.join(sandbox, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, "{}\n");
  const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "claude", sessionId }, artifactPath, cwd, accountId: "parent-account",
    status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error("parent settlement failed");
  store.admitConversationMember(settled.conversation.id, member.id);
  return artifactPath;
}

async function launch(src: string | undefined, overrides: Partial<SpawnCommandDependencies>, body: Record<string, unknown> = {}) {
  const clientAttemptId = typeof body.clientAttemptId === "string" ? body.clientAttemptId : `workspace_${crypto.randomUUID()}`;
  const account = { engine: "claude" as const, accountId: "claude-test", kind: "managed" as const,
    home: path.join(sandbox, "claude"), transcriptRoot: path.join(sandbox, "claude", "sessions"), env: { NODE_ENV: "test" as const } };
  // The request the seat command sends in-process, on the Viewer's own authority.
  const request = { headers: new Headers({ host: "127.0.0.1", ...internalServiceHeaders("orchestrator"), [VIEWER_SPAWN_CAPABILITY_HEADER]: ensureOperatorSpawnCapability() }),
    json: async () => ({ clientAttemptId, title: "Workspace binding", engine: "claude", model: defaultModelFor("claude"), role: "builder", cwd, prompt: "inspect", src, ...body }) } as unknown as NextRequest;
  const response = await executeSpawnRequest(request, {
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
  } as SpawnCommandDependencies);
  return { status: response.status, body: await response.json() as Record<string, unknown>, profile: registry.spawnReceiptForClientAttempt(clientAttemptId)?.launchProfile };
}

test("a caller's unbound decision launches unbound, whatever the parent's reach", async () => {
  const launched = await launch(fencedParent(), { workspacePrincipal: null });
  expect(launched).toMatchObject({ status: 202 });
  expect(launched.profile?.workspace).toBeUndefined();
});

test("a caller's message-authority decision is recorded with its marker", async () => {
  const launched = await launch(fencedParent(), { workspacePrincipal: { ...scope, fromMessage: true } });
  expect(launched).toMatchObject({ status: 202 });
  expect(launched.profile?.workspace).toEqual({ ...scope, fromMessage: true });
});

test("the verified Legatus service launch keeps its member binding and fences both cwd paths", async () => {
  const project = ensureLegatusProject();
  const binding = memberWorkspacePrincipal(store, member.id, project)!;
  const service = { project, role: "legatus" };
  const allowed = await launch(undefined, { workspacePrincipal: binding }, { ...service, clientAttemptId: "legatus-permitted" });
  expect(allowed).toMatchObject({ status: 202, profile: { project, workspace: binding } });
  const foreign = path.join(sandbox, "foreign");
  fs.mkdirSync(foreign);
  const refused = await launch(undefined, { workspacePrincipal: binding }, { ...service, cwd: foreign, clientAttemptId: "legatus-foreign" });
  expect(refused).toMatchObject({ status: 403, body: { code: "workspace_forbidden" } });
  expect(refused.profile).toBeUndefined();
  const allowedRepo = path.join(sandbox, "allowed-repository");
  fs.mkdirSync(path.join(allowedRepo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(allowedRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(allowedRepo, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
  const link = path.join(allowedRepo, "worktrees", "foreign-target");
  fs.mkdirSync(path.dirname(link));
  fs.symlinkSync(foreign, link, "junction");
  const lexicalProject = projectForCwd(allowedRepo);
  expect(projectForCwd(link)).toBe(lexicalProject);
  expect(projectForCwd(fs.realpathSync(link))).not.toBe(lexicalProject);
  placeProject(store, owner, lexicalProject, W);
  const escaped = await launch(undefined, { workspacePrincipal: binding }, { ...service, cwd: link, clientAttemptId: "legatus-realpath" });
  expect(escaped).toMatchObject({ status: 403, body: { code: "workspace_forbidden" } });
  expect(escaped.profile).toBeUndefined();
});

test("a team member's named account is refused past the operator's reserve; the owner's own choice passes it", async () => {
  const { BINDINGS_SOURCE } = await import("@/lib/accounts/accountsStore");
  const { seedAccountSource, clearAccountFixture } = await import("@/lib/accounts/accountsStoreFixture");
  const { ProjectAccountRefusedError } = await import("@/lib/accounts/manager");
  const { MEMBER_COOKIE, mintSession } = await import("@/lib/team/sessions");
  const project = projectForCwd(cwd)!;
  const reserved = "claude-reserved";
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "claude", accountId: reserved, project, createdAt: AT }] });
  const account = { engine: "claude" as const, accountId: reserved, kind: "managed" as const,
    home: path.join(sandbox, "claude"), transcriptRoot: path.join(sandbox, "claude", "sessions"), env: { NODE_ENV: "test" as const } };
  const exemptions: (boolean | undefined)[] = [];
  const named = async (person: Member, clientAttemptId: string) => {
    const session = mintSession(store, person.id, "passkey", { surface: "desktop", browser: "chrome" });
    const request = new NextRequest("http://127.0.0.1/api/spawn", { method: "POST",
      headers: { host: "127.0.0.1", origin: "http://127.0.0.1", "sec-fetch-site": "same-origin", "content-type": "application/json",
        cookie: `${MEMBER_COOKIE}=${session.value}` },
      body: JSON.stringify({ clientAttemptId, title: "Named account", engine: "claude", model: defaultModelFor("claude"), role: "builder",
        cwd, prompt: "inspect", accountId: reserved }) });
    const response = await executeSpawnRequest(request, {
      registry: () => registry,
      assertStructuredRuntime: () => {},
      // The seam refuses a named account past the reserve unless the caller is exempt.
      resolveHealthySpawnAccount: async (_engine, _requested, _project, _model, _tier, _ranking, options) => {
        exemptions.push(options?.reserveExempt);
        if (options?.reserveExempt) return account;
        throw new ProjectAccountRefusedError({ kind: "exhausted", resetsAt: null, allowedAccountIds: [reserved],
          reserve: { accountIds: [reserved], reason: `${reserved} is at its 85% reserve ceiling` } }, "claude", project);
      },
      resolveSpawnAccount: () => account,
      resolvePinnedSpawnAdmission: async () => ({ kind: "admissible", basis: "current", stale: false, retryAt: null }),
      runtimeHostClient: () => ({} as RuntimeHostClient),
      defer: () => {},
      storeImages: () => [],
      spawnStructuredConversation: async () => { throw new Error("deferred launch is outside admission test"); },
    } as SpawnCommandDependencies);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  try {
    const refused = await named(member, "reserve-member");
    expect(refused.status).toBe(409);
    expect(String(refused.body.error)).toContain("reserve");
    expect(registry.spawnReceiptForClientAttempt("reserve-member")).toBeFalsy();
    const admitted = await named(owner, "reserve-owner");
    expect(admitted.status).toBe(202);
    expect(exemptions).toEqual([false, true]);
  } finally {
    clearAccountFixture(BINDINGS_SOURCE);
  }
});
