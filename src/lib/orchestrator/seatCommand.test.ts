import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { AccountAdmissionChangedError, AccountMutationBusyError, withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { foreignAccountHolder } from "@/lib/accounts/accountMutation.fixture";
import { defaultModelFor } from "@/lib/agent/models";
import { AgentRegistry, agentRegistry, closeAgentRegistryForTests, setAgentRegistryForTests } from "@/lib/agent/registry";
import { spawnAdmissionBodyDigest } from "@/lib/agent/spawnIdentity";
import { OPERATOR_CORRECTION_RULE, ROLE_DEFAULTS } from "@/lib/roles/defaults";
import { resolveSpawnRole, roleFenceBlock, roleSpawnPrompt } from "@/lib/roles/registry";
import { changeProjectRoleMapping, loadRoleDefinitionsOrDefaults, saveRoleOverrides } from "@/lib/roles/store";
import { procBackend } from "@/lib/proc";
import { drainFile, writeDrain } from "@/lib/selfUpdate/drain";
import { MAX_STRUCTURED_TEXT_BYTES } from "@/lib/runtime/structuredContent";
import { changeConversationSpeed } from "@/lib/runtime/conversationSpeed";
import type { EngineHost, RuntimeTierRequest } from "@/lib/runtime/engineHost";
import { clearTelegramConnection, saveTelegramSession, writeTelegramConnection } from "@/lib/telegram/sessionStore";

import {
  HANDOFF_BOARD_REPORT_POINTER,
  HANDOFF_HEADING,
  HISTORY_BUDGET_BYTES,
  HISTORY_HEADING,
  launchOverheadBytes,
  type HandoffDigestRequest,
} from "./handoffDigest";
import { applyOnboardingPatch, writeOnboardingMarker } from "@/lib/onboarding/marker";
import { heldMandateMatches } from "@/components/conversation/heldMandate";
import {
  ORCHESTRATOR_BOARD_REPORT_DIRECTIVE,
  ORCHESTRATOR_BOARD_REPORT_DIRECTIVE_V69,
  ORCHESTRATOR_FIRST_RUN_DIRECTIVE,
  ORCHESTRATOR_INITIAL_STATUS_DIRECTIVE,
  ORCHESTRATOR_PROMPT_VERSION,
  ORCHESTRATOR_SYSTEM_PROMPT,
  orchestratorMandateForDelivery,
  orchestratorMandateStale,
  orchestratorMandateUpgraded,
  orchestratorMandateWithRoleTable,
  orchestratorRoleTable,
  ORCHESTRATOR_ROLE_TABLE_HEADING,
} from "./prompt";
import {
  closeStuckSeatIntent,
  seatTransitionBlocker,
  executeOrchestratorRotation,
  executeOrchestratorSeatRequest,
  executeLegatusSeatRequest,
  setSeatCommandDependenciesForTests,
  productionSeatCommandDependencies,
  reconcileOrchestratorSeatLaunch,
  SEAT_STORE_BUSY_REASON,
  type SeatCommandDependencies,
} from "./seatCommand";
import { NextRequest } from "next/server";
import { POST as startLegatus } from "@/app/api/legatus/route";
import { POST as designateSeat } from "@/app/api/orchestrator/seat/route";
import { POST as rotateSeat } from "@/app/api/orchestrator/rotate/route";
import { internalServiceHeaders } from "@/lib/agent/operatorAuthority";
import { createWorkspace } from "@/lib/team/workspaces";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { setOrchestratorSeatWriteHookForTests } from "./seatStore";
import { handoffTextPath, readSeatText } from "./seatText";
import * as seatCommand from "./seatCommand";
import * as seats from "./seats";
import { ensureLegatusProject, localLegatusProject } from "./legatusSeat";
import { readSelf, selfFile } from "@/lib/links/self";
import { boardFor, mutateBoard } from "@/lib/board/store";
import { canonicalProject, persistProjectAliases, projectAliasKeys } from "@/lib/projects/aliases";
import { activeOrchestratorSeats, beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, failOrchestratorSeatIntent, orchestratorRevocations, orchestratorSeatFor, readOrchestratorSeatFile, type OrchestratorSeat } from "./seats";
import { clearStoredSeatRecord, damageStoredSeatRecord, writeStoredSeatRecord } from "./seatStoreFixture";
import { SEAT_LAUNCH_STRANDED_REASON, seatLaunchNeverDispatched } from "./seatRecords";
import { parseSeatStatus, stuckSeatIntent } from "@/components/orchestrator/seatState";

let sandbox = "";
let previousStateDir: string | undefined;
beforeEach(() => {
  previousStateDir = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-command-"));
  process.env.LLV_STATE_DIR = sandbox;
});

afterEach(() => {
  setAgentRegistryForTests(null);
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const AT = "2026-07-29T00:00:00.000Z";
const NEW_ID = "conversation_33333333-3333-4333-8333-333333333333";
const OLD_ID = "conversation_44444444-4444-4444-8444-444444444444";

test("Legatus uses a local service key and replays the designation without launching again", async () => {
  const { deps, recorded } = dependencies({ resolveProject: undefined });
  expect(localLegatusProject()).toBeNull();
  expect(activeOrchestratorSeats()).toEqual([]);
  const request = { cwd: sandbox, clientRequestId: "legatus-designation" };
  const first = await executeLegatusSeatRequest(request, () => true, deps);
  const project = `legatus:${readSelf()?.installId}`;
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(first.body).toMatchObject({ project, seat: { project, path: "/tmp/new.jsonl" } });
  expect(recorded.spawns).toHaveLength(1);
  expect(recorded.spawns[0]).toMatchObject({ project, role: "legatus", engine: "codex" });
  expect((await executeLegatusSeatRequest(request, () => true, deps)).body).toMatchObject({ project, replayed: true });
  expect(recorded.spawns).toHaveLength(1);
  expect(persistProjectAliases([{ source: project, target: "other-project", displayName: "Other project" }])).toBe(false);
  expect(persistProjectAliases([{ source: "other-project", target: project, displayName: "Legatus" }])).toBe(false);
  expect(canonicalProject(project)).toBe(project);
  expect(projectAliasKeys(project)).toEqual([project]);
  expect(mutateBoard(project, 0, []).ok).toBe(false);
  expect(boardFor(project).revision).toBe(0);
});

test("Legatus start and rotation deliver the seat mandate without worker completion", async () => {
  const { deps, recorded } = dependencies({ resolveProject: undefined });
  const start = await executeLegatusSeatRequest({ cwd: sandbox, clientRequestId: "legatus-start-prompt" }, () => true, deps);
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  const rotation = await executeOrchestratorRotation({
    project: start.body.project, cwd: sandbox, clientRequestId: "legatus-rotate-prompt",
  }, { ...deps, spawn: async (body) => {
    recorded.spawns.push(body);
    return { status: 200, body: { ok: true, conversationId: OLD_ID } };
  } });
  expect(rotation.status, JSON.stringify(rotation.body)).toBe(200);
  expect(recorded.spawns).toHaveLength(2);
  expect(recorded.spawns[1]!.prompt).toContain(HANDOFF_HEADING);
  for (const body of recorded.spawns) {
    const role = resolveSpawnRole(body);
    if (!role.ok || role.value?.role !== "legatus") throw new Error("Legatus spawn did not resolve");
    if (typeof body.prompt !== "string") throw new Error("Seat mandate missing from spawn");
    const prompt = roleSpawnPrompt(role.value, body.prompt);
    expect(prompt).toBe(`${role.value.scaffold}\n\n${body.prompt}`);
    expect(body.prompt).toStartWith(ROLE_DEFAULTS.find(role => role.id === "legatus")!.promptScaffold);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES);
  }
});

describe("seat request session admission", () => {
  const startBody = { clientRequestId: "start-with-owner" };
  const ownerId = "m_owner_start";
  const memberId = "m_member_start";
  const workspaceId = `w_${"d".repeat(32)}`;

  let restoreCommands: (() => void) | undefined;

  beforeEach(() => {
    setSystemTime(new Date(AT));
    resetTeamStoreForTests();
    const store = teamStore();
    const owner = { id: ownerId, name: "Owner", role: "owner" as const, status: "active" as const, color: "teal" as const,
      telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
    store.insertMember(owner);
    store.insertMember({ ...owner, id: memberId, role: "member", name: "Member" });
    createWorkspace(store, owner, { id: workspaceId, name: "Workspace", projects: ["proj-a"] });
    store.putWorkspaceMember(workspaceId, memberId, "member", ownerId, AT);
  });

  afterEach(() => {
    restoreCommands?.();
    restoreCommands = undefined;
    closeAgentRegistryForTests();
    resetTeamStoreForTests();
    setSeatCommandDependenciesForTests(null);
    setOrchestratorSeatWriteHookForTests(null);
    setSystemTime();
  });

  function useCommands(deps: SeatCommandDependencies) {
    setSeatCommandDependenciesForTests(deps);
    const designate = seatCommand.executeOrchestratorSeatRequest;
    const start = seatCommand.executeLegatusSeatRequest;
    const seat = spyOn(seatCommand, "executeOrchestratorSeatRequest").mockImplementation(
      (body, _, trigger, admission, rotation) => designate(body, deps, trigger, admission, rotation));
    const legatus = spyOn(seatCommand, "executeLegatusSeatRequest").mockImplementation(
      (body, current) => start(body, current, deps));
    restoreCommands = () => { legatus.mockRestore(); seat.mockRestore(); };
  }

  function session(member = ownerId) {
    const store = teamStore();
    const issued = mintSession(store, member, "claim", { surface: "desktop", browser: "chrome" });
    return {
      headers: { cookie: `${MEMBER_COOKIE}=${issued.value}` },
      revoke: () => { expect(store.revokeSession(issued.session.id, AT)).toBe(true); },
    };
  }

  function atSeatWrite(action: () => void) {
    setOrchestratorSeatWriteHookForTests(() => {
      setOrchestratorSeatWriteHookForTests(null);
      action();
    });
  }

  function post(route: string, body: Record<string, unknown>, headers: Record<string, string>) {
    return new NextRequest(`http://localhost/api/${route}`, { method: "POST",
      headers: { host: "localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  }

  function revokeDuringBody(request: NextRequest, revoke: () => void) {
    const readBody = request.json.bind(request);
    request.json = async () => {
      const body = await readBody();
      revoke();
      return body;
    };
  }

  for (const route of ["seat", "rotate"] as const) {
    for (const actor of ["owner", "member"]) {
      test(`${route} explains an unavailable project account to the ${actor}`, async () => {
        teamStore().putWorkspaceDefaults(workspaceId, { accounts: { claude: ["spare"] } });
        const { deps, recorded } = dependencies({ engineReadiness: () => "signed-out" });
        useCommands(deps);
        if (route === "rotate") {
          const incumbent = { project: "proj-a", clientRequestId: "seat-before-refusal", conversationId: OLD_ID, now: AT };
          beginOrchestratorSeatIntent({ ...incumbent, mandate: "Own the board", mode: "existing" });
          completeOrchestratorSeatIntent({ ...incumbent, path: path.join(sandbox, "seat.jsonl") });
        }
        const send = route === "seat" ? designateSeat : rotateSeat;
        const response = await send(post(`orchestrator/${route}`, { project: "proj-a", mandate: "Own the board", engine: "claude",
          clientRequestId: "seat-account-unavailable" }, session(actor === "owner" ? ownerId : memberId).headers));
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(409);
        expect(body).toMatchObject({ code: "ENGINE_NOT_CONNECTED",
          error: "No account from this project's list is available for this engine. Sign in, add an account to the project or change engines." });
        expect(JSON.stringify(body)).not.toContain("spare");
        expect(recorded.spawns).toHaveLength(0);
      });
    }

    test(`${route} requires both the owner's session and the matching outside account choice`, async () => {
      teamStore().putWorkspaceDefaults(workspaceId, { accounts: { claude: ["spare"] } });
      const { deps, recorded } = dependencies({ projectRoot: () => sandbox,
        engineReadiness: (_, project) => project === null ? "connected" : "signed-out" });
      const spawn = deps.spawn;
      deps.spawn = async (body, autonomous, admission) => {
        expect(admission?.readinessProject).toBeNull();
        admission?.assertAccount?.(String(body.accountId));
        return spawn(body, autonomous, admission);
      };
      useCommands(deps);
      if (route === "rotate") {
        const incumbent = { project: "proj-a", clientRequestId: "seat-before-choice", conversationId: OLD_ID, now: AT };
        beginOrchestratorSeatIntent({ ...incumbent, mandate: "Own the board", mode: "existing" });
        completeOrchestratorSeatIntent({ ...incumbent, path: path.join(sandbox, "seat.jsonl") });
      }
      const send = route === "seat" ? designateSeat : rotateSeat;
      const submit = (headers: Record<string, string>, outsideAccountId?: string) =>
        send(post(`orchestrator/${route}`, { project: "proj-a", mandate: "Own the board", engine: "claude",
          clientRequestId: "seat-account-choice", accountId: "primary", outsideAccountId }, headers));
      const owner = session().headers;
      for (const response of [await submit(owner), await submit(owner, "spare"),
        await submit(session(memberId).headers, "primary"), await submit(internalServiceHeaders("mcp"), "primary")]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: "outside_account_list", admission: "refused" });
      }
      expect(recorded.spawns).toHaveLength(0);
      const accepted = await submit(owner, "primary");
      expect(accepted.status, JSON.stringify(await accepted.json())).toBe(200);
      expect(recorded.spawns[0]?.accountId).toBe("primary");
    });
  }

  test("a project account signing out at spawn keeps the project remedy on the failed seat", async () => {
    teamStore().putWorkspaceDefaults(workspaceId, { accounts: { codex: ["spare"] } });
    const { deps } = dependencies({
      projectRoot: () => sandbox,
      engineReadiness: () => "connected",
      spawn: async () => ({ status: 409, body: { code: "ENGINE_NOT_CONNECTED",
        details: { engine: "codex", reason: "signed-out" }, error: "no Codex account is signed in" } }),
    });
    useCommands(deps);
    const response = await designateSeat(post("orchestrator/seat", { project: "proj-a", mandate: "Own the board",
      engine: "codex", model: "gpt-6.1-sol", clientRequestId: "seat-account-signed-out" }, session().headers));
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(409);
    expect(body.error).toContain("project's list");
    expect(body.seat.intent.error).toBe(body.error);
  });

  test("an automatic replacement drops a foreign pin and checks the actual account again at reservation", async () => {
    const store = teamStore();
    store.putWorkspaceDefaults(workspaceId, { accounts: { claude: ["spare"] } });
    const incumbent = { project: "proj-a", clientRequestId: "seat-before-recovery", conversationId: OLD_ID, now: AT };
    beginOrchestratorSeatIntent({ ...incumbent, mandate: "Own the board", mode: "existing" });
    const active = completeOrchestratorSeatIntent({ ...incumbent, path: path.join(sandbox, "seat.jsonl") });
    if (active.kind !== "activated") throw new Error(active.kind);
    const { deps } = dependencies({
      automaticReplacementHold: () => null,
      spawn: async (body, _, admission) => {
        expect(body.accountId).toBeUndefined();
        expect(() => admission!.assertAccount!("spare")).not.toThrow();
        store.putWorkspaceDefaults(workspaceId, { accounts: { claude: ["other"] } });
        expect(() => admission!.assertAccount!("spare")).toThrow();
        return { status: 200, body: { ok: true, conversationId: NEW_ID } };
      },
    });
    const result = await executeOrchestratorRotation({ ...spawnRequest(), accountId: "primary" }, deps, null,
      { autonomous: true, automaticReplacement: { conversationId: OLD_ID, seatEpoch: active.seat.seatEpoch } });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
  });

  for (const route of ["seat", "rotate"] as const) {
    for (const kind of ["project", "Legatus"] as const) {
      test.each(["body read", "intent admission"])(`${route} refuses the ${kind} seat change on revocation during %s`, async barrier => {
        const { deps, recorded } = dependencies({ projectRoot: () => sandbox });
        useCommands(deps);
        const project = kind === "project" ? "proj-a" : ensureLegatusProject();
        if (route === "rotate") {
          const incumbent = { project, clientRequestId: "seat-before-rotation", conversationId: OLD_ID, now: AT };
          beginOrchestratorSeatIntent({ ...incumbent, mandate: "Own the board", mode: "existing" });
          completeOrchestratorSeatIntent({ ...incumbent, path: path.join(sandbox, "seat.jsonl") });
        }
        const body = { project, mandate: "Own the board", clientRequestId: "session-admission",
          workspaceMemberId: ownerId, assertOwner: true };
        const send = route === "seat" ? designateSeat : rotateSeat;
        const request = (headers: Record<string, string>) => post(`orchestrator/${route}`, body, headers);
        const before = readOrchestratorSeatFile();
        const identity = readSelf();
        const liveMember = route === "rotate" && kind === "Legatus" ? ownerId : memberId;
        const revoked = session(barrier === "body read" ? liveMember : ownerId);
        const pending = request(revoked.headers);
        if (barrier === "body read") revokeDuringBody(pending, revoked.revoke);
        else atSeatWrite(revoked.revoke);
        const refused = await send(pending);
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ admission: "refused" });
        expect(readOrchestratorSeatFile()).toEqual(before);
        expect(readSelf()).toEqual(identity);
        expect(recorded.spawns).toHaveLength(0);
        expect(recorded.identityStamps).toHaveLength(0);

        const live = session(liveMember);
        const accepted = await send(request(live.headers));
        expect(accepted.status, JSON.stringify(await accepted.json())).toBe(200);
        const active = orchestratorSeatFor(project).active;
        expect(active?.conversationId).toBe(NEW_ID);
        if (liveMember === memberId) expect(active?.workspace?.memberId).toBe(memberId);
        expect(recorded.spawns).toHaveLength(1);
        const replay = await send(request(internalServiceHeaders("mcp")));
        expect(replay.status).toBe(200);
        expect(await replay.json()).toMatchObject({ replayed: true });
        expect(recorded.spawns).toHaveLength(1);
      });
    }
  }

  test.each(["body read", "intent admission"])("first Legatus start refuses revocation during %s", async barrier => {
    const { deps, recorded } = dependencies({ resolveProject: undefined });
    useCommands(deps);
    const owner = session();
    const request = post("legatus", startBody, owner.headers);
    if (barrier === "body read") revokeDuringBody(request, owner.revoke);
    else atSeatWrite(owner.revoke);
    const before = readOrchestratorSeatFile();
    const refused = await startLegatus(request);
    expect(refused.status).toBe(403);
    expect(readOrchestratorSeatFile()).toEqual(before);
    expect(recorded.spawns).toHaveLength(0);
    expect(recorded.identityStamps).toHaveLength(0);
    if (barrier === "body read") expect(fs.existsSync(selfFile())).toBe(false);
    const accepted = await startLegatus(post("legatus", startBody, session().headers));
    expect(accepted.status).toBe(200);
    expect(recorded.spawns).toHaveLength(1);
    expect(orchestratorSeatFor(localLegatusProject()!).active?.intent.clientRequestId).toBe(startBody.clientRequestId);
  });

  test.each(["repair", "stamp"])("completed Legatus replay checks the session before the identity %s", async barrier => {
    const registry = agentRegistry();
    const transcript = path.join(sandbox, "legatus.jsonl");
    const conversation = registry.ensureConversation("codex", transcript, null);
    const { deps, recorded } = dependencies({
      runtimeIdentity: () => ({ engine: "codex", model: "fixture-model" }),
      spawn: async body => {
        recorded.spawns.push(body);
        return { status: 200, body: { ok: true, conversationId: conversation.id, path: transcript } };
      },
    });
    useCommands(deps);
    const owner = session();
    const start = (headers: Record<string, string>) => startLegatus(post("legatus", startBody, headers));
    expect((await start(owner.headers)).status).toBe(200);
    const project = localLegatusProject()!;
    if (barrier === "repair") {
      const record = readOrchestratorSeatFile();
      writeStoredSeatRecord({ ...record, seats: { [project]: { ...record.seats[project], model: null } } });
    }
    const before = readOrchestratorSeatFile();
    const identity = readSelf();
    // The initial launch used the recording stub, so the real registry still needs its stamp.
    deps.stampRegistryIdentity = productionSeatCommandDependencies.stampRegistryIdentity;
    const registryBefore = registry.storageDiagnostics().revision;
    const repair = seats.repairOrchestratorSeatRuntimeIdentity;
    const afterRepair = barrier === "stamp" ? spyOn(seats, "repairOrchestratorSeatRuntimeIdentity").mockImplementation(input => {
      const result = repair(input);
      owner.revoke();
      return result;
    }) : null;
    if (barrier === "repair") atSeatWrite(owner.revoke);
    try {
      expect((await start(owner.headers)).status).toBe(403);
    } finally { afterRepair?.mockRestore(); }
    expect(readOrchestratorSeatFile()).toEqual(before);
    expect(readSelf()).toEqual(identity);
    expect(registry.storageDiagnostics().revision).toBe(registryBefore);
    expect(recorded.spawns).toHaveLength(1);

    const replay = await start(session().headers);
    expect(replay.status).toBe(200);
    const model = barrier === "repair" ? "fixture-model" : before.seats[project]!.model;
    expect(await replay.json()).toMatchObject({ replayed: true, seat: { model } });
    expect(registry.conversation(conversation.id)?.agentRole).toBe("orchestrator");
    expect(orchestratorSeatFor(project).active?.model).toBe(model);
    expect(recorded.spawns).toHaveLength(1);
  });
});

test("Legatus designation and same-key replay leave a connected Telegram grant with the orchestrator seat", async () => {
  const session = saveTelegramSession(randomBytes(32).toString("hex"));
  writeTelegramConnection({ version: 1, status: "connected", credentialRef: session.credentialRef,
    identity: null, lastHealthCheckAt: AT, errorCode: null, identityIdUpgradedAt: null });
  const { deps, recorded } = dependencies({ resolveProject: undefined });
  const request = { cwd: sandbox, clientRequestId: "legatus-designation-telegram" };
  const first = await executeLegatusSeatRequest(request, () => true, deps);
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(recorded.spawns).toHaveLength(1);
  expect(recorded.spawns[0]).not.toHaveProperty("mcpServers");
  expect(orchestratorSeatFor(first.body.project as string).active?.telegramGrant).toBe(false);
  expect((await executeLegatusSeatRequest(request, () => true, deps)).body).toMatchObject({ project: first.body.project, replayed: true });
  expect(recorded.spawns).toHaveLength(1);
});

for (const shared of [false, true]) test(`completed seat replay awaits registry identity publication without blocking the Viewer (shared=${shared})`, async () => {
  const { registryLockHolder } = await import("@/lib/agent/registryLockHolderFixture");
  const sqliteFilename = path.join(sandbox, shared ? "state.sqlite" : "registry.sqlite");
  const registry = new AgentRegistry(path.join(sandbox, "registry.json"), undefined, undefined, { sqliteMode: "sqlite", sqliteFilename });
  const transcript = path.join(sandbox, "seat.jsonl");
  const conversation = registry.ensureConversation("codex", transcript, null);
  setAgentRegistryForTests(registry);
  const { deps } = dependencies({
    conversationTarget: () => ({ kind: "eligible", conversationId: conversation.id, path: transcript, cwd: sandbox, project: "proj-a", engine: "codex" }),
    stampRegistryIdentity: seat => { registry.stampOrchestratorSeatIdentity(seat); },
  });
  const request = { project: "proj-a", mandate: "Own the fixture board", clientRequestId: "registry-seat-replay", conversationId: conversation.id };
  const holder = registryLockHolder(sqliteFilename);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const identityAdmission = Promise.withResolvers<void>();
  const accountMutationWrite = registry.accountMutationWrite.bind(registry);
  registry.accountMutationWrite = async (label, write, guard, options) => {
    if (label === "registry.seat-identity") identityAdmission.resolve();
    return accountMutationWrite(label, write, guard, options);
  };
  try {
    expect((await executeOrchestratorSeatRequest(request, deps)).status).toBe(200);
    await holder.hold();
    let finished = false;
    let lastTick = performance.now();
    let maxLoopGapMs = 0;
    const sampleLoop = () => {
      const now = performance.now();
      maxLoopGapMs = Math.max(maxLoopGapMs, now - lastTick);
      lastTick = now;
      if (!finished) timer = setTimeout(sampleLoop, 5);
    };
    timer = setTimeout(sampleLoop, 5);
    const replayWork = executeOrchestratorSeatRequest(request, deps);
    await identityAdmission.promise;
    await holder.release();
    const replay = await replayWork;
    finished = true;
    await new Promise(resolve => { timer = setTimeout(resolve, 10); });
    expect(maxLoopGapMs).toBeLessThan(50);
    expect(replay.status).toBe(200);
    expect(registry.conversation(conversation.id)?.agentRole).toBe("orchestrator");
  } finally { clearTimeout(timer); await holder.close(); registry.close(); }
});

test("seat activation waits for runtime evidence outside the lease and preserves a racing designation", async () => {
  const { deps, recorded } = dependencies();
  let enter!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { enter = resolve; });
  const slow = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const work = executeOrchestratorSeatRequest({ project: "proj-a", cwd: "/workspace", mandate: "Run the board", clientRequestId: "activation-race" }, deps, null, {
    replacementHold: async () => { if (++calls === 2) { enter(); await slow; } return null; },
  });
  try {
    await ready;
    await withAccountMutationLockAsync(() => {
      failOrchestratorSeatIntent("proj-a", "activation-race", "superseded", AT);
      beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Replacement", clientRequestId: "race-winner", mode: "spawn", now: AT });
    }, { waitMs: 100 });
    release(); await work;
    expect(orchestratorSeatFor("proj-a").pending?.intent.clientRequestId).toBe("race-winner");
    expect(recorded.identityStamps).toEqual([]);
  } finally { release(); await work; }
});

test("seat command publishes pre-admission evidence for validation and target refusals", async () => {
  for (const input of [
    { project: "", mandate: "own the board", clientRequestId: "refusal_01" },
    { project: "proj-a", mandate: "", clientRequestId: "refusal_01" },
    { project: "proj-a", mandate: "own the board", clientRequestId: "invalid" },
    { project: "proj-a", mandate: "own the board", clientRequestId: "refusal_01", conversationId: "invalid" },
    { project: "proj-a", mandate: "own the board", clientRequestId: "refusal_01", conversationId: NEW_ID },
  ]) {
    const { deps, recorded } = dependencies({ conversationTarget: () => null });
    const result = await executeOrchestratorSeatRequest(input, deps);
    expect(result.status).toBe(input.conversationId === NEW_ID ? 404 : 400);
    expect(result.body).toMatchObject({ admission: "refused" });
    expect(recorded.spawns).toEqual([]);
    expect(recorded.deliveries).toEqual([]);
    expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: null, pending: null });
  }
});

test.each([undefined, "", " ", "\n\t"])("a missing or blank mandate %j is refused before the correction upgrade", async (mandate) => {
  const { deps, recorded } = dependencies();
  const result = await executeOrchestratorSeatRequest({ ...spawnRequest(), mandate }, deps);
  expect(result).toEqual({ status: 400, body: { error: "mandate is required", admission: "refused" } });
  expect(recorded.spawns).toEqual([]);
  expect(recorded.deliveries).toEqual([]);
  expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: null, pending: null, history: [] });
});

interface Recorded {
  spawns: Record<string, unknown>[];
  deliveries: { conversationId: string; clientMessageId: string; text: string }[];
  digests: HandoffDigestRequest[];
  identityStamps: OrchestratorSeat[];
}

function dependencies(overrides: Partial<SeatCommandDependencies> = {}): { deps: SeatCommandDependencies; recorded: Recorded } {
  const recorded: Recorded = { spawns: [], deliveries: [], digests: [], identityStamps: [] };
  const deps: SeatCommandDependencies = {
    resolveProject: project => ({ project, displayName: project }),
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, state: "settled", conversationId: NEW_ID, path: "/tmp/new.jsonl", launchId: "launch_1" } };
    },
    deliver: async (input) => {
      recorded.deliveries.push({ conversationId: input.conversationId, clientMessageId: input.clientMessageId, text: input.text });
      return { ok: true, outcome: "delivered" };
    },
    conversationTarget: (conversationId) => ({
      kind: "eligible",
      conversationId,
      path: `/tmp/${conversationId.slice(-4)}.jsonl`,
      cwd: "/workspace",
      project: "proj-a",
      engine: "claude",
    }),
    stampRegistryIdentity: (seat) => { recorded.identityStamps.push(seat); },
    /* No test in this file reaches the real summarizer: the seam is injected,
       so nothing here spawns a process, opens a socket, or reads an account. */
    summarizeHandoffs: async (request) => {
      recorded.digests.push(request);
      return { kind: "fallback", reason: "unavailable" };
    },
    launchSettlement: () => ({ kind: "unknown" }),
    runtimeIdentity: () => ({ engine: null, model: null }),
    /* Predecessors resolve and hold turns unless a test says otherwise: the
       handover's lineage walk (#1757) asks this before naming a conversation to
       read, and asks it WITHOUT requiring a cwd. */
    resolvedConversation: (conversationId) => ({
      conversationId,
      path: `/tmp/${conversationId.slice(-4)}.jsonl`,
      holdsTurns: true,
      cwd: "/workspace",
    }),
    now: () => AT,
    ...overrides,
  };
  return { deps, recorded };
}

/** Durable residue of an accepting request that died between begin and
    activate: a pending spawn intent holding the launch receipt id. */
function seedPendingLaunchIntent(input: {
  clientRequestId: string;
  launchId: string | null;
  error?: string | null;
  engine?: string | null;
  model?: string | null;
  legacyRuntimeShape?: boolean;
  legacyTelegramShape?: boolean;
  telegramGrant?: boolean;
}): void {
  writeStoredSeatRecord({
    schemaVersion: 1,
    nextSeatEpoch: 2,
    seats: {},
    pending: {
      "proj-a": {
        project: "proj-a",
        seatEpoch: 1,
        conversationId: null,
        path: null,
        ...(input.legacyRuntimeShape ? {} : {
          engine: input.engine ?? null,
          model: input.model ?? null,
        }),
        ...(input.legacyTelegramShape ? {} : { telegramGrant: input.telegramGrant ?? false }),
        mandate: "own the board",
        promptVersion: null,
        predecessorConversationId: null,
        state: "pending",
        intent: { clientRequestId: input.clientRequestId, mode: "spawn", launchId: input.launchId, error: input.error ?? null },
        designatedAt: AT,
        activatedAt: null,
      },
    },
    revocations: [],
  });
}

function seedLegacyActiveSeat(clientRequestId: string): void {
  writeStoredSeatRecord({
    schemaVersion: 1,
    nextSeatEpoch: 2,
    seats: {
      "proj-a": {
        project: "proj-a",
        seatEpoch: 1,
        conversationId: NEW_ID,
        path: "/tmp/new.jsonl",
        mandate: "own the board",
        promptVersion: null,
        predecessorConversationId: null,
        state: "active",
        intent: { clientRequestId, mode: "spawn", launchId: "launch_legacy", error: null },
        designatedAt: AT,
        activatedAt: AT,
      },
    },
    pending: {},
    revocations: [],
  });
}

const spawnRequest = (clientRequestId = "req_00000001") => ({
  project: "proj-a",
  mandate: "own the board",
  clientRequestId,
  engine: "claude",
  model: "opus",
  cwd: "/tmp",
});

test("spawn mode designates and injects together: mandate rides the spawn prompt and the seat activates", async () => {
  const { deps, recorded } = dependencies();
  const result = await executeOrchestratorSeatRequest(spawnRequest(), deps);
  expect(result.status).toBe(200);
  expect(result.body.conversationId).toBe(NEW_ID);
  expect(recorded.spawns).toHaveLength(1);
  expect(recorded.spawns[0]).toMatchObject({
    role: "orchestrator",
    project: "proj-a",
    title: "orchestrator · own the board",
    clientAttemptId: "req_00000001",
  });
  expect(String(recorded.spawns[0]!.prompt)).toStartWith("own the board");
  const { active, pending } = orchestratorSeatFor("proj-a");
  expect(active?.conversationId).toBe(NEW_ID);
  expect(active?.mandate).toBe(`own the board\n\n${OPERATOR_CORRECTION_RULE}`);
  expect(pending).toBeNull();
});

test("the production seat launch builder grants a connected operator Telegram account", async () => {
  const { deps, recorded } = dependencies();
  const session = saveTelegramSession("placeholder-session-for-seat-launch-test");
  writeTelegramConnection({ version: 1, status: "connected", credentialRef: session.credentialRef,
    identity: null, lastHealthCheckAt: AT, errorCode: null, identityIdUpgradedAt: null });
  expect((await executeOrchestratorSeatRequest(spawnRequest(), deps)).status).toBe(200);
  expect(recorded.spawns[0]?.mcpServers).toEqual(["telegram"]);
});

test("the production seat launch builder withholds Telegram while disconnected", async () => {
  const { deps, recorded } = dependencies();
  expect((await executeOrchestratorSeatRequest(spawnRequest(), deps)).status).toBe(200);
  expect(recorded.spawns[0]).not.toHaveProperty("mcpServers");
});

for (const connectedFirst of [true, false]) test(`pending seat replay preserves its ${connectedFirst ? "granted" : "denied"} Telegram selection`, async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_00000001", launchId: "launch_live",
    engine: "claude", model: "opus", telegramGrant: connectedFirst });
  if (!connectedFirst) {
    const session = saveTelegramSession("placeholder-session-for-seat-replay-test");
    writeTelegramConnection({ version: 1, status: "connected", credentialRef: session.credentialRef,
      identity: null, lastHealthCheckAt: AT, errorCode: null, identityIdUpgradedAt: null });
  } else clearTelegramConnection();
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: NEW_ID, path: null } };
    },
  });
  expect((await executeOrchestratorSeatRequest(spawnRequest(), deps)).status).toBe(200);
  expect(recorded.spawns).toHaveLength(1);
  expect(recorded.spawns[0]?.mcpServers).toEqual(connectedFirst ? ["telegram"] : undefined);
  expect(orchestratorSeatFor("proj-a").active?.telegramGrant).toBe(connectedFirst);
});

test("legacy pending seat without a saved Telegram choice refuses with a recovery reason", async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_00000001", launchId: "launch_live",
    engine: "claude", model: "opus", legacyTelegramShape: true });
  const { deps, recorded } = dependencies();
  const result = await executeOrchestratorSeatRequest(spawnRequest(), deps);
  expect(result.status).toBe(409);
  expect(result.body).toMatchObject({ code: "legacy_telegram_selection_unavailable" });
  expect(recorded.spawns).toHaveLength(0);
});

test("spawn mode freezes omitted runtime fields to the resolved orchestrator defaults", async () => {
  const { deps, recorded } = dependencies();
  const result = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "own the board",
    clientRequestId: "req_00000003",
    cwd: "/tmp",
  }, deps);

  expect(result.status).toBe(200);
  expect(recorded.spawns[0]).toMatchObject({ engine: "claude", model: "opus" });
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({
    engine: "claude",
    model: "opus",
    runtimeIdentityFrozen: true,
  });
});

test("a seat designated after the identity wave stamps registry role, membership, and rotation lineage", async () => {
  const registry = new AgentRegistry(path.join(sandbox, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  const oldPath = path.join(sandbox, "old.jsonl");
  const newPath = path.join(sandbox, "new.jsonl");
  const oldConversation = registry.ensureConversation("claude", oldPath, null);
  const newConversation = registry.ensureConversation("codex", newPath, null);
  registry.runIdentityWaveMigration({
    now: AT,
    transcriptTitle: () => null,
    sharedPathForLegacy: () => null,
    orchestratorSeats: [],
  });
  const { deps } = dependencies({
    conversationTarget: (conversationId) => ({
      kind: "eligible",
      conversationId,
      path: conversationId === oldConversation.id ? oldPath : newPath,
      cwd: sandbox,
      project: "proj-a",
      engine: "claude",
    }),
    stampRegistryIdentity: (seat) => { registry.stampOrchestratorSeatIdentity(seat); },
  });

  await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "own the first wave",
    clientRequestId: "req_00001001",
    conversationId: oldConversation.id,
  }, deps);
  await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "own the next wave",
    clientRequestId: "req_00001002",
    conversationId: newConversation.id,
  }, deps);

  const snapshot = registry.snapshot();
  expect(snapshot.identityMigrations["identity-wave-a-d-913"]).toBeDefined();
  expect(snapshot.conversations[oldConversation.id]).toMatchObject({ agentRole: "orchestrator", delegationDepth: 0 });
  expect(snapshot.conversations[newConversation.id]).toMatchObject({ agentRole: "orchestrator", delegationDepth: 0 });
  expect(snapshot.memberships[newConversation.id]).toContainEqual(expect.objectContaining({
    kind: "orchestrator",
    containerId: "proj-a",
    parentConversationId: oldConversation.id,
  }));
  expect(snapshot.lineageEdges[newConversation.id]).toMatchObject({
    parentConversationId: oldConversation.id,
    role: "orchestrator",
  });
});

test("a completed seat replay repairs a failed registry stamp without revalidating the target", async () => {
  let stampAttempts = 0;
  let targetReads = 0;
  const { deps, recorded } = dependencies({
    conversationTarget: (conversationId) => {
      targetReads += 1;
      return targetReads === 1
        ? { kind: "eligible", conversationId, path: path.join(sandbox, "existing.jsonl"), cwd: sandbox, project: "proj-a", engine: "claude" as const }
        : null;
    },
    stampRegistryIdentity: () => {
      stampAttempts += 1;
      if (stampAttempts === 1) throw new Error("temporary registry write failure");
    },
  });
  const request = {
    project: "proj-a",
    mandate: "own repairs",
    clientRequestId: "req_00001003",
    conversationId: OLD_ID,
  };

  /* The stamp throws AFTER the activation write, so there is no pending intent
     left to record it on; what #1757 guarantees is that the caller is answered
     with the reason instead of an unhandled rejection reaching the route as a
     bodyless 500. The replay below is what repairs the stamp. */
  const interrupted = await executeOrchestratorSeatRequest(request, deps);
  expect(interrupted).toMatchObject({
    status: 500,
    body: { code: "seat_transition_failed", error: "temporary registry write failure" },
  });
  const replay = await executeOrchestratorSeatRequest(request, deps);

  expect(replay).toMatchObject({ status: 200, body: { replayed: true, conversationId: OLD_ID } });
  expect(stampAttempts).toBe(2);
  expect(targetReads).toBe(1);
  expect(recorded.deliveries).toHaveLength(1);
});

/* create_orchestrator sends the default mandate with the current version. */
test("a new default seat is spawned with the current routing policy and its version", async () => {
  const { deps, recorded } = dependencies();
  const result = await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000041"), mandate: ORCHESTRATOR_SYSTEM_PROMPT, promptVersion: ORCHESTRATOR_PROMPT_VERSION }, deps);

  expect(result.status).toBe(200);
  const delivered = String(recorded.spawns[0]!.prompt);
  expect(delivered).toStartWith(ORCHESTRATOR_SYSTEM_PROMPT);
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({ mandate: expect.stringContaining(ORCHESTRATOR_SYSTEM_PROMPT), promptVersion: ORCHESTRATOR_PROMPT_VERSION });
});

test("a new seat is handed the roles its own project runs", async () => {
  const config = { engine: "codex" as const, model: "gpt-6-astra", effort: "medium" };
  changeProjectRoleMapping("proj-a", { reviewer: { config } }, {});
  changeProjectRoleMapping("proj-b", { verifier: { config } }, {});
  const { deps, recorded } = dependencies();
  const result = await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000043"), mandate: ORCHESTRATOR_SYSTEM_PROMPT, promptVersion: ORCHESTRATOR_PROMPT_VERSION }, deps);
  expect(result.status).toBe(200);
  const row = (role: string) => String(recorded.spawns[0]!.prompt).split("\n").find((line) => line.startsWith(`| ${role} |`))!;
  expect(row("reviewer")).toContain(config.model);
  expect(row("verifier")).not.toContain(config.model);
});

for (const version of [64, 65]) test(`a stored v${version} default is delivered the current policy without rewriting its recorded version`, async () => {
  const v64 = fs.readFileSync(path.join(import.meta.dir, `fixtures/mandate-v${version}.txt`), "utf8");
  const { deps, recorded } = dependencies();
  const result = await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000042"), mandate: v64, promptVersion: version }, deps);

  expect(result.status).toBe(200);
  const delivered = String(recorded.spawns[0]!.prompt);
  // A retained launch keeps its board paragraph until version-based rotation.
  expect(delivered).toStartWith(ORCHESTRATOR_SYSTEM_PROMPT.replace(ORCHESTRATOR_BOARD_REPORT_DIRECTIVE, ORCHESTRATOR_BOARD_REPORT_DIRECTIVE_V69));
  /* The seat keeps the version it was recorded on, so it still reads as stale
     and its next rotation rebuilds the core from the default. */
  expect(orchestratorSeatFor("proj-a").active?.promptVersion).toBe(version);
});

test("a caller-edited current-version mandate stores the correction duty and receives the status directive once", async () => {
  const { deps, recorded } = dependencies();
  const mandate = "custom current-version mandate";
  const result = await executeOrchestratorSeatRequest({
    ...spawnRequest("req_00000021"),
    mandate,
    promptVersion: ORCHESTRATOR_PROMPT_VERSION,
  }, deps);

  expect(result.status).toBe(200);
  const delivered = String(recorded.spawns[0]!.prompt);
  expect(delivered).toStartWith(mandate);
  expect(delivered.split(ORCHESTRATOR_INITIAL_STATUS_DIRECTIVE)).toHaveLength(2);
  expect(delivered.split(OPERATOR_CORRECTION_RULE)).toHaveLength(2);
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({
    mandate: `${mandate}\n\n${OPERATOR_CORRECTION_RULE}`,
    promptVersion: ORCHESTRATOR_PROMPT_VERSION,
  });
});

test("a completed seat replay preserves the incumbent engine and model from its durable intent", async () => {
  const { deps, recorded } = dependencies();
  const request = {
    ...spawnRequest("req_00001005"),
    engine: "codex",
    model: "gpt-5.6-sol",
  };

  expect((await executeOrchestratorSeatRequest(request, deps)).status).toBe(200);
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({
    conversationId: NEW_ID,
    engine: "codex",
    model: "gpt-5.6-sol",
  });

  const replay = await executeOrchestratorSeatRequest({
    project: request.project,
    mandate: request.mandate,
    clientRequestId: request.clientRequestId,
    cwd: request.cwd,
  }, deps);

  expect(replay).toMatchObject({ status: 200, body: { replayed: true, conversationId: NEW_ID } });
  expect(recorded.spawns).toHaveLength(1);
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({ engine: "codex", model: "gpt-5.6-sol" });
});

test("a legacy active seat replay recovers incumbent runtime metadata", async () => {
  const clientRequestId = "req_legacy_active";
  seedLegacyActiveSeat(clientRequestId);
  const { deps } = dependencies({
    runtimeIdentity: () => ({ engine: "codex", model: "gpt-5.6-sol" }),
  });

  const replay = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "own the board",
    clientRequestId,
    cwd: "/tmp",
  }, deps);

  expect(replay).toMatchObject({ status: 200, body: { replayed: true, conversationId: NEW_ID } });
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({ engine: "codex", model: "gpt-5.6-sol" });
});

test("legacy runtime discovery releases the lease and cannot stamp a superseded seat", async () => {
  seedLegacyActiveSeat("legacy_runtime_race");
  let held: boolean | undefined;
  const { deps, recorded } = dependencies({ runtimeIdentity: () => {
    held = fs.existsSync(path.join(sandbox, "account-selection.lock"));
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Replacement", clientRequestId: "runtime_race_winner", mode: "existing", now: AT });
    completeOrchestratorSeatIntent({ project: "proj-a", clientRequestId: "runtime_race_winner", conversationId: OLD_ID, path: "/fixture/replacement.jsonl", engine: "codex", model: "gpt-5.6-sol", now: AT });
    return { engine: "claude", model: "opus" };
  } });
  await executeOrchestratorSeatRequest({ project: "proj-a", mandate: "own the board", clientRequestId: "legacy_runtime_race", cwd: "/fixture" }, deps);
  expect(held).toBe(false);
  expect(recorded.identityStamps).toEqual([]);
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(OLD_ID);
});

test("an admitted asynchronous spawn activates the seat from its durable conversation id", async () => {
  const { deps } = dependencies({
    spawn: async () => ({
      status: 202,
      body: {
        ok: true,
        state: "starting",
        launched: false,
        conversationId: NEW_ID,
        launchId: "launch_async",
      },
    }),
  });

  const result = await executeOrchestratorSeatRequest(spawnRequest(), deps);

  expect(result.status).toBe(202);
  expect(result.body).toMatchObject({
    accepted: true,
    state: "accepted",
    conversationId: NEW_ID,
    launchId: "launch_async",
  });
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(NEW_ID);
  expect(orchestratorSeatFor("proj-a").active?.intent.launchId).toBe("launch_async");
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
});

test("a restarted caller replays the accepted launch from the durable seat receipt", async () => {
  const { deps } = dependencies({
    spawn: async () => ({
      status: 202,
      body: { ok: true, state: "starting", launched: false, conversationId: NEW_ID, launchId: "launch_resume" },
    }),
  });
  await executeOrchestratorSeatRequest(spawnRequest("req_00000015"), deps);
  const { deps: resumed, recorded } = dependencies({
    spawn: async () => {
      throw new Error("a completed accepted launch must replay from durable state");
    },
    /* Still launching: the reserved conversation has no transcript yet, which
       is what «accepted» means and what the answer below reports. The Viewer
       cannot resolve it either — that is the same fact, asked the way the
       reconciler asks it. */
    conversationTarget: () => null,
    resolvedConversation: () => null,
  });

  const replay = await executeOrchestratorSeatRequest(spawnRequest("req_00000015"), resumed);

  expect(replay).toMatchObject({
    status: 200,
    body: { replayed: true, accepted: true, state: "accepted", conversationId: NEW_ID, launchId: "launch_resume" },
  });
  expect(recorded.spawns).toEqual([]);
});

test("a failed spawn leaves no active seat and terminalizes the attempt with its reason", async () => {
  const { deps } = dependencies({
    spawn: async () => ({ status: 400, body: { error: "directory does not exist" } }),
  });
  const result = await executeOrchestratorSeatRequest(spawnRequest(), deps);
  expect(result.status).toBe(400);
  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active).toBeNull();
  /* Issue #1757: the burnt epoch is readable history at once, and the answer
     carries the row that was written. */
  expect(pending).toBeNull();
  expect(history).toMatchObject([{ reason: "terminal_error", seat: { intent: { error: "directory does not exist" } } }]);
  expect(result.body.seat).toMatchObject({ intent: { error: "directory does not exist" } });
});

test("a retry after a failed spawn replays the SAME clientAttemptId and completes exactly once", async () => {
  let attempts = 0;
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      attempts += 1;
      return attempts === 1
        ? { status: 500, body: { error: "transient" } }
        : { status: 200, body: { ok: true, conversationId: NEW_ID, path: null } };
    },
  });
  await executeOrchestratorSeatRequest(spawnRequest(), deps);
  const retried = await executeOrchestratorSeatRequest(spawnRequest(), deps);
  expect(retried.status).toBe(200);
  expect(recorded.spawns.map((body) => body.clientAttemptId)).toEqual(["req_00000001", "req_00000001"]);
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(NEW_ID);
});

test("a completed request replayed by its key spawns and delivers NOTHING a second time", async () => {
  const { deps, recorded } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);
  const replay = await executeOrchestratorSeatRequest(spawnRequest(), deps);
  expect(replay.status).toBe(200);
  expect(replay.body.replayed).toBe(true);
  expect(recorded.spawns).toHaveLength(1);
  expect(recorded.deliveries).toHaveLength(0);
});

test("selecting an EXISTING conversation delivers a caller-edited current-version mandate once", async () => {
  const { deps, recorded } = dependencies();
  const result = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "updated mandate",
    promptVersion: ORCHESTRATOR_PROMPT_VERSION,
    clientRequestId: "req_00000002",
    conversationId: OLD_ID,
  }, deps);
  expect(result.status).toBe(200);
  expect(recorded.spawns).toHaveLength(0);
  expect(recorded.deliveries).toHaveLength(1);
  expect(recorded.deliveries[0]).toMatchObject({
    conversationId: OLD_ID,
    clientMessageId: "orchmandate_req_00000002",
  });
  expect(recorded.deliveries[0]!.text).toStartWith("updated mandate");
  expect(recorded.deliveries[0]!.text.split(ORCHESTRATOR_INITIAL_STATUS_DIRECTIVE)).toHaveLength(2);
  expect(recorded.deliveries[0]!.text.split(OPERATOR_CORRECTION_RULE)).toHaveLength(2);
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({
    conversationId: OLD_ID,
    mandate: `updated mandate\n\n${OPERATOR_CORRECTION_RULE}`,
    promptVersion: ORCHESTRATOR_PROMPT_VERSION,
  });
});

test("adopting a model-less Codex conversation records its engine-specific effective model", async () => {
  const registry = new AgentRegistry(path.join(sandbox, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  const transcript = path.join(sandbox, "model-less-codex.jsonl");
  fs.writeFileSync(transcript, "", "utf8");
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd: sandbox,
    role: "orchestrator",
    launchProfile: { title: "Adopt model-less Codex conversation" },
  });
  if (begun.kind !== "created") throw new Error("expected a spawn receipt");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "model-less-codex" },
    artifactPath: transcript,
    cwd: sandbox,
    accountId: null,
    launchProfile: begun.receipt.launchProfile,
    status: "live",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const target = productionSeatCommandDependencies.conversationTarget(begun.receipt.conversationId);
  if (!target || target.kind !== "eligible") throw new Error("expected an eligible Codex target");
  const { deps } = dependencies({
    conversationTarget: productionSeatCommandDependencies.conversationTarget,
    runtimeIdentity: productionSeatCommandDependencies.runtimeIdentity,
  });

  const result = await executeOrchestratorSeatRequest({
    project: target.project,
    mandate: "Own the Codex project",
    clientRequestId: "req_model_less_codex_1",
    conversationId: begun.receipt.conversationId,
  }, deps);

  expect(result.status).toBe(200);
  expect(orchestratorSeatFor(target.project).active).toMatchObject({
    engine: "codex",
    model: defaultModelFor("codex"),
  });
});

test("a replayed adoption keeps its original target during an ABA-shaped retry", async () => {
  let releaseDelivery: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseDelivery = resolve; });
  let entered!: () => void;
  const bothDeliveries = new Promise<void>(resolve => { entered = resolve; });
  const { deps, recorded } = dependencies({
    conversationTarget: (conversationId) => ({
      kind: "eligible",
      conversationId,
      path: `/tmp/${conversationId.slice(-4)}.jsonl`,
      cwd: "/workspace",
      project: "proj-a",
      engine: "claude",
    }),
    deliver: async (input) => {
      recorded.deliveries.push({ conversationId: input.conversationId, clientMessageId: input.clientMessageId, text: input.text });
      if (recorded.deliveries.length === 2) entered();
      await gate;
      return { ok: true, outcome: "delivered" };
    },
  });
  const first = executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "m",
    clientRequestId: "req_00000014",
    conversationId: OLD_ID,
  }, deps);
  const replay = executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "recomposed",
    clientRequestId: "req_00000014",
    conversationId: NEW_ID,
  }, deps);

  await bothDeliveries;
  expect(recorded.deliveries.map((delivery) => delivery.conversationId)).toEqual([OLD_ID, OLD_ID]);
  releaseDelivery();
  await Promise.all([first, replay]);
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(OLD_ID);
});

test("a failed delivery keeps the incumbent seated and reports a recoverable state", async () => {
  const { deps } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);
  const { deps: failing } = dependencies({
    deliver: async () => ({ ok: false, error: "host is dead" }),
  });
  const result = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "next mandate",
    clientRequestId: "req_00000003",
    conversationId: OLD_ID,
  }, failing);
  expect(result.status).toBe(502);
  expect(result.body.code).toBe("mandate_delivery_failed");
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(NEW_ID);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
  expect(orchestratorSeatFor("proj-a").history.at(-1)).toMatchObject({
    reason: "terminal_error",
    seat: { intent: { error: "host is dead" } },
  });
});

test("AXIS 1/2 SEPARATION: replacement revokes MANAGER-LEVEL authority only — the predecessor's session is never touched", async () => {
  const { deps } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);
  const result = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "successor mandate",
    clientRequestId: "req_00000004",
    conversationId: OLD_ID,
  }, deps);
  expect(result.status).toBe(200);
  /* Designation switched, predecessor durably revoked as manager… */
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(OLD_ID);
  /* …and its host and ordinary Viewer access are left exactly as they were:
     revocation is an axis-2 act, killing a session would be an axis-1 one.
     The seat flow holds no retirement path at all now (#1761 deleted the
     unused retire module), so there is nothing here that could touch it. */
});

test("an unknown existing conversation is refused before any intent exists", async () => {
  const { deps } = dependencies({ conversationTarget: () => null });
  const result = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "m",
    clientRequestId: "req_00000006",
    conversationId: OLD_ID,
  }, deps);
  expect(result.status).toBe(404);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
});

test("adoption refuses a conversation whose project, cwd, transcript, or lifecycle is ineligible before creating an intent", async () => {
  const candidates = [
    { kind: "eligible", conversationId: OLD_ID, path: "/tmp/old.jsonl", cwd: "/workspace", project: "proj-b" },
    { kind: "ineligible", code: "invalid_cwd", error: "conversation cwd is unavailable" },
    { kind: "ineligible", code: "missing_transcript", error: "conversation transcript is unavailable" },
    { kind: "ineligible", code: "conversation_ineligible", error: "conversation is superseded" },
  ];

  for (const [index, candidate] of candidates.entries()) {
    const { deps, recorded } = dependencies({
      conversationTarget: () => candidate as never,
    });
    const result = await executeOrchestratorSeatRequest({
      project: "proj-a",
      mandate: "m",
      clientRequestId: `req_00000${index}2`,
      conversationId: OLD_ID,
    }, deps);

    expect(result.status).toBe(409);
    expect(recorded.spawns).toEqual([]);
    expect(recorded.deliveries).toEqual([]);
    expect(orchestratorSeatFor("proj-a").pending).toBeNull();
  }
});

test("rotation reserves the successor on the incumbent's task without changing its launch parent", async () => {
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const { loadTasks, saveTasks } = await import("@/lib/tasks/store");
  saveTasks([]);
  const registry = new AgentRegistry(path.join(sandbox, "rotation-membership.json"), undefined, undefined, { sqliteMode: "off" });
  const launches: string[] = [];
  const { deps } = dependencies({
    spawn: async (body) => {
      const result = registry.beginSpawnRequest({
        engine: "claude", cwd: "/workspace", explicitProject: "proj-a",
        role: "orchestrator", origin: { kind: "operator" }, transport: "structured",
        clientAttemptId: String(body.clientAttemptId), requestDigest: spawnAdmissionBodyDigest(body),
        launchProfile: emptyLaunchProfile({ cwd: "/workspace", title: String(body.title) }),
      });
      if (result.kind === "conflict") throw new Error("unexpected conflict");
      expect(result.receipt.launchProfile.parentConversationId).toBeNull();
      launches.push(result.receipt.conversationId);
      return { status: 200, body: { ok: true, conversationId: result.receipt.conversationId, path: null } };
    },
  });
  expect((await executeOrchestratorSeatRequest(spawnRequest(), deps)).status).toBe(200);
  const original = loadTasks()[0]!;
  saveTasks([{ ...original, text: "Keep the operator's seat title", details: "Keep these notes", board: "shown" }]);
  for (const clientRequestId of ["rotation_membership_1", "rotation_membership_2"]) {
    expect((await executeOrchestratorRotation({ project: "proj-a", clientRequestId }, deps)).status).toBe(200);
  }
  const tasks = loadTasks();
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ id: original.id, text: "Keep the operator's seat title", details: "Keep these notes", board: "shown" });
  expect(tasks[0]!.assignments.map(a => a.conversationId)).toEqual(launches);
});

test("rotation composes a bounded handoff, switches designation atomically, and links both cards", async () => {
  const { deps } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);

  const SUCCESSOR = "conversation_55555555-5555-4555-8555-555555555555";
  const { deps: rotating } = dependencies({
    spawn: async (body) => {
      recorded2.push(body);
      return { status: 200, body: { ok: true, conversationId: SUCCESSOR, path: "/tmp/successor.jsonl" } };
    },
    /* The report's own work never settles here: the rotation must answer
       without it (docs/design/board-maintenance-report.md §5.1). */
    startBoardReport: (seat) => {
      reports.push(seat);
      void new Promise<never>(() => {});
    },
  });
  const recorded2: Record<string, unknown>[] = [];
  const reports: Parameters<NonNullable<SeatCommandDependencies["startBoardReport"]>>[0][] = [];
  const result = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00000010",
    handoffNotes: "Prioritize the review queue.",
  }, rotating);

  expect(result.status).toBe(200);
  expect(result.body.rotatedFrom).toMatchObject({ conversationId: NEW_ID });
  const spawnedPrompt = String(recorded2[0]!.prompt);
  expect(orchestratorSeatFor("proj-a").active?.promptVersion).toBe(ORCHESTRATOR_PROMPT_VERSION);
  expect(spawnedPrompt).toContain(NEW_ID);
  expect(spawnedPrompt).toContain(`conversation_messages({"clientRequestId":"rotation-predecessor-recent-turns-${NEW_ID}","conversationId":"${NEW_ID}","roles":["user","assistant"],"limit":40})`);
  expect(spawnedPrompt).not.toContain(`/tmp/${NEW_ID.slice(-4)}.jsonl`);
  /* The open-task list moved into the board maintenance report (§5.5). */
  expect(spawnedPrompt).toContain(HANDOFF_BOARD_REPORT_POINTER);
  expect(spawnedPrompt).not.toContain("Open board tasks for this project");
  expect(spawnedPrompt).toContain("Prioritize the review queue.");
  expect(spawnedPrompt).not.toContain("full text: ");

  const { active } = orchestratorSeatFor("proj-a");
  /* The successor's epoch starts one report, and only the successor's. */
  expect(reports).toEqual([{ project: "proj-a", seatEpoch: active!.seatEpoch, conversationId: SUCCESSOR, path: "/tmp/successor.jsonl" }]);
  expect(active?.conversationId).toBe(SUCCESSOR);
  /* Bidirectional lineage, both cards preserved: the seat names its
     predecessor, the revocation names its successor, and nothing killed or
     superseded the incumbent's session. */
  expect(active?.predecessorConversationId).toBe(NEW_ID);
  expect(orchestratorRevocations()).toEqual([expect.objectContaining({
    conversationId: NEW_ID,
    successorConversationId: SUCCESSOR,
  })]);
});

test.each(["codex", "claude"] as const)("a %s rotation delivers the current mandate to the successor", async (engine) => {
  const seeded = dependencies();
  await executeOrchestratorSeatRequest({
    ...spawnRequest("req_00000031"),
    mandate: "v3 rules: you do not talk to the user",
    promptVersion: 3,
  }, seeded.deps);
  expect(orchestratorSeatFor("proj-a").active?.promptVersion).toBe(3);

  const successor = "conversation_66666666-6666-4666-8666-666666666666";
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successor, path: "/tmp/successor-default.jsonl" } };
    },
  });
  const result = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00000032",
    mandate: ORCHESTRATOR_SYSTEM_PROMPT,
    engine,
    model: defaultModelFor(engine),
  }, deps);

  expect(result.status).toBe(200);
  expect(result.body.mandateDisposition).toBe("replaced");
  const active = orchestratorSeatFor("proj-a").active;
  expect(active).toMatchObject({ conversationId: successor, promptVersion: ORCHESTRATOR_PROMPT_VERSION });
  expect(active?.mandate).toStartWith(ORCHESTRATOR_SYSTEM_PROMPT);
  expect(recorded.spawns).toHaveLength(1);
  const launch = recorded.spawns[0]!;
  expect(launch.engine).toBe(engine);
  expect(launch.prompt).toBe(orchestratorMandateWithRoleTable(active!.mandate, active!.roleTable ?? null));
  const workRules = String(launch.prompt).split("## How work runs\n")[1]!.split("\n\n")[0]!;
  expect(workRules).toContain("one visible spawn_agent (live role, taskId, existing cwd)");
  expect(workRules).toContain("isolated pipeline and required checks for repository edits");
});

test.each([false, true])("an older seat rotates onto the default version (legacy keep flag=%s)", async (keepIncumbentMandate) => {
  const seeded = dependencies();
  await executeOrchestratorSeatRequest({
    ...spawnRequest("req_00000033"),
    mandate: `${ORCHESTRATOR_SYSTEM_PROMPT}\n\n${HANDOFF_HEADING}\nPrior rotation notes.`,
    promptVersion: ORCHESTRATOR_PROMPT_VERSION - 1,
  }, seeded.deps);
  // Stored rotations include a handoff, so their mandate is never byte-equal
  // to the default even when its core happens to be current.
  const incumbent = orchestratorSeatFor("proj-a").active!;
  expect(incumbent.promptVersion).toBe(ORCHESTRATOR_PROMPT_VERSION - 1);
  const successor = "conversation_66666666-6666-4666-8666-666666666666";
  const { deps } = dependencies({
    spawn: async () => ({ status: 200, body: { ok: true, conversationId: successor, path: "/tmp/successor-default.jsonl" } }),
  });
  const result = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00000034", keepIncumbentMandate }, deps);

  expect(result.status).toBe(200);
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({ conversationId: successor, promptVersion: ORCHESTRATOR_PROMPT_VERSION });
});

test("a no-mandate rotation refreshes the version and retains bounded handoff history", async () => {
  const olderCore = "Edited seat rules: keep the operator's triage order and limit: 200.";
  const seeded = dependencies();
  await executeOrchestratorSeatRequest({
    ...spawnRequest("req_00000037"),
    mandate: `${olderCore}\n\n${HISTORY_HEADING}\nThe seat before last merged the exporter lane.\n\n${HANDOFF_HEADING}\nThe last seat left the digest lane parked on review.`,
    promptVersion: ORCHESTRATOR_PROMPT_VERSION - 1,
  }, seeded.deps);

  const successor = "conversation_66666666-6666-4666-8666-666666666666";
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successor, path: "/tmp/successor-rebuilt.jsonl" } };
    },
  });
  const result = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00000038" }, deps);

  expect(result.status).toBe(200);
  const active = orchestratorSeatFor("proj-a").active;
  expect(active).toMatchObject({ conversationId: successor, promptVersion: ORCHESTRATOR_PROMPT_VERSION });
  expect(result.body.mandateDisposition).toBe("replaced");
  expect(recorded.digests).toHaveLength(1);
  expect(recorded.spawns).toHaveLength(1);
  const prompt = String(recorded.spawns[0]!.prompt);
  const delivered = [prompt, ...await readHandoffFiles("proj-a", prompt)].join("\n\n");
  expect(delivered).toContain("merged the exporter lane");
  expect(delivered).toContain("digest lane parked on review");
});

test("an EDITED mandate over a stale seat records no version, so the successor is neither flagged stale nor prefilled over on the next rotation (#1452)", async () => {
  const seeded = dependencies();
  await executeOrchestratorSeatRequest({
    ...spawnRequest("req_00000035"),
    mandate: "v3 rules: you do not talk to the user",
    promptVersion: 3,
  }, seeded.deps);

  const successor = "conversation_66666666-6666-4666-8666-666666666666";
  const { deps } = dependencies({
    spawn: async () => ({ status: 200, body: { ok: true, conversationId: successor, path: "/tmp/successor-edited.jsonl" } }),
  });
  /* The dock posts the text without a version: the v13 default plus one line. */
  const result = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00000036",
    mandate: `${ORCHESTRATOR_SYSTEM_PROMPT}\n\nAlso: report in Ukrainian.`,
  }, deps);

  expect(result.status).toBe(200);
  const active = orchestratorSeatFor("proj-a").active;
  expect(active).toMatchObject({ conversationId: successor, promptVersion: null });
  expect(orchestratorMandateStale(active?.promptVersion)).toBe(false);
  expect(active?.mandate).toContain("Also: report in Ukrainian.");
});

test("a current-version rotation override receives one directive while its stored mandate stays raw", async () => {
  const seeded = dependencies();
  await executeOrchestratorSeatRequest({
    ...spawnRequest("req_00000022"),
    mandate: ORCHESTRATOR_SYSTEM_PROMPT,
    promptVersion: ORCHESTRATOR_PROMPT_VERSION,
  }, seeded.deps);

  const successor = "conversation_66666666-6666-4666-8666-666666666666";
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successor, path: "/tmp/successor-override.jsonl" } };
    },
  });
  const result = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00000023",
    mandate: "rotation override mandate",
  }, deps);

  expect(result.status).toBe(200);
  const delivered = String(recorded.spawns[0]!.prompt);
  expect(delivered).toStartWith("rotation override mandate");
  expect(delivered.split(ORCHESTRATOR_INITIAL_STATUS_DIRECTIVE)).toHaveLength(2);
  const active = orchestratorSeatFor("proj-a").active;
  expect(active).toMatchObject({ conversationId: successor, promptVersion: null });
  expect(active?.mandate).toStartWith("rotation override mandate");
  expect(active?.mandate).not.toContain(ORCHESTRATOR_INITIAL_STATUS_DIRECTIVE);
});

test("an adoption racing an in-flight rotation is refused while the rotation keeps one durable successor", async () => {
  const seeded = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest("req_00000020"), seeded.deps);

  let releaseSpawn: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseSpawn = resolve; });
  const successor = "conversation_77777777-7777-4777-8777-777777777777";
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      await gate;
      return { status: 200, body: { ok: true, conversationId: successor, path: "/tmp/successor.jsonl" } };
    },
  });
  const rotating = executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00000021" }, deps);
  const adoption = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "adopt me",
    clientRequestId: "req_00000022",
    conversationId: OLD_ID,
  }, deps);

  expect(adoption).toMatchObject({ status: 409, body: { code: "seat_intent_in_progress" } });
  expect(recorded.deliveries).toEqual([]);
  releaseSpawn();
  const rotated = await rotating;

  expect(rotated.status).toBe(200);
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(successor);
  expect(orchestratorRevocations()).toEqual([expect.objectContaining({ conversationId: NEW_ID, successorConversationId: successor })]);
});

test("HIGH 5: a spawn-mode designation for an ALREADY-SEATED project refuses instead of silently unseating the incumbent", async () => {
  const { deps, recorded } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);
  expect(recorded.spawns).toHaveLength(1);

  /* An ordinary retry-with-a-fresh-key, or a second create for a project that
     already has its orchestrator: this must NOT become an accidental rotation
     with no handoff. */
  const refused = await executeOrchestratorSeatRequest(spawnRequest("req_00000099"), deps);
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe("already_designated");
  expect(String(refused.body.error)).toContain("rotate_orchestrator");
  /* Nothing spawned, nothing revoked, incumbent untouched. */
  expect(recorded.spawns).toHaveLength(1);
  expect(orchestratorRevocations()).toEqual([]);
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(NEW_ID);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();

  /* Rotation remains the explicit way through (proven in the rotation test),
     and the internal replaceIncumbent opt-in it uses works: */
  const replaced = await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000100"), replaceIncumbent: true }, deps);
  expect(replaced.status).toBe(200);
});

test("replaceIncumbent bound to a stale seat epoch is refused and the live seat stays designated", async () => {
  const { deps, recorded } = dependencies();
  expect((await executeOrchestratorSeatRequest(spawnRequest("req_00000200"), deps)).status).toBe(200);
  const vacated = orchestratorSeatFor("proj-a").active!;
  /* Another designation lands after the create form read the seat. */
  const live = await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000201"), replaceIncumbent: true }, deps);
  expect(live.status).toBe(200);
  const seated = orchestratorSeatFor("proj-a").active!;
  expect(seated.seatEpoch).toBeGreaterThan(vacated.seatEpoch);
  const spawnsBefore = recorded.spawns.length;

  const refused = await executeOrchestratorSeatRequest({
    ...spawnRequest("req_00000202"),
    replaceIncumbent: true,
    expectedIncumbentSeatEpoch: vacated.seatEpoch,
  }, deps);
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe("incumbent_changed");
  expect(recorded.spawns).toHaveLength(spawnsBefore);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(seated.conversationId);
  expect(orchestratorRevocations().some((revocation) => revocation.conversationId === seated.conversationId)).toBeFalse();

  /* The epoch of the seat actually designated still replaces it. */
  const replaced = await executeOrchestratorSeatRequest({
    ...spawnRequest("req_00000203"),
    replaceIncumbent: true,
    expectedIncumbentSeatEpoch: seated.seatEpoch,
  }, deps);
  expect(replaced.status).toBe(200);
});

test("rotation with no incumbent refuses and points at create", async () => {
  const { deps } = dependencies();
  const result = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00000011" }, deps);
  expect(result.status).toBe(409);
  expect(result.body.code).toBe("no_incumbent");
});

test("a STILL-LIVE pending replay completes with the ORIGINAL mandate, not a recomposed one", async () => {
  /* No recorded error and no settlement to reconcile: the intent is genuinely
     in flight, so its own key finishes IT — a retry that recomposed its text
     must not deliver a second variant against the same spawn receipt. */
  seedPendingLaunchIntent({ clientRequestId: "req_00000001", launchId: "launch_live", engine: "claude", model: "opus" });
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: NEW_ID, path: null } };
    },
  });

  await executeOrchestratorSeatRequest({ ...spawnRequest(), mandate: "recomposed differently" }, deps);

  const prompts = recorded.spawns.map((body) => String(body.prompt));
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toStartWith("own the board");
  expect(prompts[0]!.split(ORCHESTRATOR_INITIAL_STATUS_DIRECTIVE)).toHaveLength(2);
  expect(prompts[0]).not.toContain("recomposed differently");
});

test("a same-key retry after a TERMINAL spawn rejection recomposes instead of respawning the failed mandate", async () => {
  let attempts = 0;
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      attempts += 1;
      return attempts === 1
        ? { status: 500, body: { error: "transient" } }
        : { status: 200, body: { ok: true, conversationId: NEW_ID, path: null } };
    },
  });
  await executeOrchestratorSeatRequest(spawnRequest(), deps);
  expect(orchestratorSeatFor("proj-a").history.at(-1)?.seat.intent.error).toBe("transient");

  /* Ambiguous failures keep the key client-side, so the retry arrives on the
     SAME one. The errored intent is terminal: it is cleared, not replayed, and
     the corrected mandate is the one that spawns (issue #1067 AC 5). */
  await executeOrchestratorSeatRequest({ ...spawnRequest(), mandate: "recomposed differently" }, deps);

  const prompts = recorded.spawns.map((body) => String(body.prompt));
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toStartWith("recomposed differently");
  /* The successor title is derived from the mandate that actually spawned, so
     the recomposed retry is titled by ITS text, not the failed one's. */
  expect(recorded.spawns.map((body) => body.title)).toEqual([
    "orchestrator · own the board",
    "orchestrator · recomposed differently",
  ]);
  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active?.conversationId).toBe(NEW_ID);
  expect(pending).toBeNull();
  expect(history).toMatchObject([{ reason: "terminal_error", seat: { intent: { clientRequestId: "req_00000001", error: "transient" } } }]);
});

test("a pending replay sends its first attempt's role table after a role was edited in between (#1880)", async () => {
  /* The spawn admission fence answers a clientAttemptId by its request digest,
     so this stub keeps that contract: a changed body under a known attempt id
     is a conflict. The first attempt never answers, as when the process that
     sent it died, which leaves its intent pending for the same key to finish. */
  const admitted = new Map<string, string>();
  let calls = 0;
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      calls += 1;
      const attempt = String(body.clientAttemptId);
      const digest = spawnAdmissionBodyDigest(body);
      const known = admitted.get(attempt);
      if (known && known !== digest) return { status: 409, body: { error: "request digest conflict", code: "conflict" } };
      admitted.set(attempt, digest);
      if (calls === 1) return new Promise<never>(() => {});
      return { status: 200, body: { ok: true, conversationId: NEW_ID, path: null } };
    },
  });

  void executeOrchestratorSeatRequest(spawnRequest(), deps);
  await Bun.sleep(0);
  expect(recorded.spawns).toHaveLength(1);
  expect(orchestratorSeatFor("proj-a").pending?.intent.error).toBeNull();

  const builder = ROLE_DEFAULTS.find((role) => role.id === "builder")!;
  const effort = builder.config.effort === "low" ? "high" : "low";
  saveRoleOverrides({ builder: { config: { ...builder.config, effort } } });

  const replay = await executeOrchestratorSeatRequest(spawnRequest(), deps);

  expect(replay.status).toBe(200);
  const prompts = recorded.spawns.map((body) => String(body.prompt));
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toBe(prompts[0]!);
  expect(prompts[1]).toContain(`| builder | ${builder.config.engine} | ${builder.config.model} | ${builder.config.effort} |`);
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(NEW_ID);

  /* A fresh designation still reads the registry as it is now. */
  const fresh = await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000002"), replaceIncumbent: true }, deps);
  expect(fresh.status).toBe(200);
  expect(String(recorded.spawns[2]?.prompt)).toContain(`| builder | ${builder.config.engine} | ${builder.config.model} | ${effort} |`);
});

/* v58 upgrades a mandate (the maintenance practice, the current working rule
   16) when a request composes a new intent. A seat request an earlier release
   admitted under v57 can stay pending across the upgrade, and its retry must
   send the first attempt's bytes: the spawn fence answers its clientAttemptId
   by request digest, an adoption's receipts answer its clientMessageId, and
   the upgrade can carry a near-bound mandate past the envelope it was
   admitted under. */
const V57_MANDATE = fs.readFileSync(path.join(import.meta.dir, "fixtures/mandate-v57.txt"), "utf8");
const MAINTENANCE_BULLET = "- Maintenance (dead code, stale mechanisms, flaky tests, check cost) is report first:";
const V57_KEY = "req_00005701";

/** A v57 mandate whose first message, as v57 delivery sent it, is
    `firstMessageBytes` with the spawn scaffold; null keeps the default. */
function v57Mandate(firstMessageBytes: number | null): string {
  if (firstMessageBytes === null) return V57_MANDATE;
  const shell = `${V57_MANDATE}\n\n${HISTORY_HEADING}\n\n\n${orchestratorRoleTable(ROLE_DEFAULTS)}`;
  const padding = firstMessageBytes - Buffer.byteLength(shell) - launchOverheadBytes("spawn", { mode: "standard" });
  return `${V57_MANDATE}\n\n${HISTORY_HEADING}\n${"h".repeat(padding)}`;
}

/** Durable residue of a v57 request that died before its launch settled. The
    returned text is what v57 delivery sent: no directive was missing and no
    shipped text needed replacing, so the role table follows the mandate. */
function seedV57Intent(mandate: string, mode: "spawn" | "existing"): string {
  const roleTable = orchestratorRoleTable(ROLE_DEFAULTS);
  const begun = beginOrchestratorSeatIntent({
    project: "proj-a", mandate, roleTable, clientRequestId: V57_KEY, mode,
    ...(mode === "spawn" ? { engine: "claude", model: "opus", telegramGrant: false } : { conversationId: OLD_ID, engine: "claude" }),
    promptVersion: 57, now: AT,
  });
  expect(begun.kind).toBe("begun");
  return `${mandate}\n\n${roleTable}`;
}

test.each([
  { name: "ordinary", firstMessageBytes: null },
  { name: "near-bound", firstMessageBytes: 31_900 },
])("a pending $name v57 spawn completes across the upgrade under its key with its first bytes", async ({ firstMessageBytes }) => {
  const mandate = v57Mandate(firstMessageBytes);
  const overhead = launchOverheadBytes("spawn", { mode: "standard" });
  if (firstMessageBytes !== null) {
    expect(Buffer.byteLength(`${mandate}\n\n${orchestratorRoleTable(ROLE_DEFAULTS)}`) + overhead).toBe(firstMessageBytes);
    expect(Buffer.byteLength(orchestratorMandateForDelivery(mandate)) + overhead).toBeGreaterThan(MAX_STRUCTURED_TEXT_BYTES);
  }
  const firstMessage = seedV57Intent(mandate, "spawn");
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: NEW_ID, path: null } };
    },
  });

  const replay = await executeOrchestratorSeatRequest({ ...spawnRequest(V57_KEY), mandate, promptVersion: 57 }, deps);

  expect(replay.status).toBe(200);
  expect(recorded.spawns).toHaveLength(1);
  expect(recorded.spawns[0]).toMatchObject({ clientAttemptId: V57_KEY, prompt: firstMessage });
  expect(String(recorded.spawns[0]!.prompt)).not.toContain(MAINTENANCE_BULLET);
  const { active, pending } = orchestratorSeatFor("proj-a");
  expect(pending).toBeNull();
  expect(active).toMatchObject({ conversationId: NEW_ID, mandate, promptVersion: 57, intent: { clientRequestId: V57_KEY } });
});

test.each([
  { name: "ordinary", firstMessageBytes: null },
  { name: "near-bound", firstMessageBytes: 31_900 },
])("a pending $name v57 adoption delivers its first bytes under the same message id across the upgrade", async ({ firstMessageBytes }) => {
  /* Existing mode adds no launch overhead, so the near-bound case sits as
     close to the envelope as the spawn case does. */
  const mandate = v57Mandate(firstMessageBytes === null ? null : firstMessageBytes - launchOverheadBytes("spawn", { mode: "standard" }));
  const firstMessage = seedV57Intent(mandate, "existing");
  const { deps, recorded } = dependencies();

  const replay = await executeOrchestratorSeatRequest({ project: "proj-a", mandate, clientRequestId: V57_KEY, conversationId: OLD_ID, promptVersion: 57 }, deps);

  expect(replay.status).toBe(200);
  expect(recorded.deliveries).toEqual([{ conversationId: OLD_ID, clientMessageId: expect.stringContaining(V57_KEY), text: firstMessage }]);
  expect(orchestratorSeatFor("proj-a")).toMatchObject({ pending: null, active: { conversationId: OLD_ID, mandate } });
});

test("an oversized upgraded mandate begins no intent, and replays only its own live one", async () => {
  const mandate = v57Mandate(31_900);
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: NEW_ID, path: null } };
    },
  });

  /* No intent for this key: refused before anything is read or written. */
  const fresh = await executeOrchestratorSeatRequest({ ...spawnRequest(V57_KEY), mandate }, deps);
  expect(fresh.status).toBe(413);
  expect(fresh.body).toMatchObject({ code: "mandate_too_large", admission: "refused" });
  expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: null, pending: null });

  /* The key's intent ends while the retry reconciles it: the deferred
     refusal stands, the failed intent is not replaced by an oversized one,
     and nothing spawns. */
  seedV57Intent(mandate, "spawn");
  const failed = dependencies({
    spawn: deps.spawn,
    launchSettlement: () => ({ kind: "failed", error: "launch exited before a transcript materialized" }),
  });
  const ended = await executeOrchestratorSeatRequest({ ...spawnRequest(V57_KEY), mandate }, failed.deps);
  expect(ended.status).toBe(413);
  expect(ended.body).toMatchObject({ code: "mandate_too_large", admission: "refused" });
  expect(recorded.spawns).toEqual([]);
  const settled = orchestratorSeatFor("proj-a");
  expect(settled).toMatchObject({ active: null, pending: null });
  expect(settled.history).toMatchObject([{ seat: { mandate, intent: { clientRequestId: V57_KEY, error: "launch exited before a transcript materialized" } } }]);

  /* The key no longer holds an intent: its next retry is refused up front. */
  const again = await executeOrchestratorSeatRequest({ ...spawnRequest(V57_KEY), mandate }, deps);
  expect(again.status).toBe(413);
  expect(recorded.spawns).toEqual([]);
  expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: null, pending: null, history: [{ seat: { intent: { clientRequestId: V57_KEY } } }] });
});

test("a new intent records the upgraded mandate, so its own retry sends the same bytes", async () => {
  let calls = 0;
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      calls += 1;
      if (calls === 1) return new Promise<never>(() => {});
      return { status: 200, body: { ok: true, conversationId: NEW_ID, path: null } };
    },
  });
  const request = { ...spawnRequest("req_00005801"), mandate: V57_MANDATE };

  void executeOrchestratorSeatRequest(request, deps);
  await Bun.sleep(0);
  expect(orchestratorSeatFor("proj-a").pending?.mandate).toBe(orchestratorMandateUpgraded(V57_MANDATE));
  const replay = await executeOrchestratorSeatRequest(request, deps);

  expect(replay.status).toBe(200);
  const prompts = recorded.spawns.map((body) => String(body.prompt));
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toBe(prompts[0]!);
  expect(prompts[0]).toStartWith(`${orchestratorMandateWithRoleTable(orchestratorMandateUpgraded(V57_MANDATE), null)}\n\n`);
  expect(prompts[0]).toContain(MAINTENANCE_BULLET);
});

test("a pending adoption replay delivers its first attempt's role table under the same message id (#1880)", async () => {
  let calls = 0;
  const { deps, recorded } = dependencies({
    deliver: async (input) => {
      recorded.deliveries.push({ conversationId: input.conversationId, clientMessageId: input.clientMessageId, text: input.text });
      calls += 1;
      if (calls === 1) return new Promise<never>(() => {});
      return { ok: true, outcome: "delivered" };
    },
  });
  const request = { project: "proj-a", mandate: "own the board", clientRequestId: "req_00000001", conversationId: OLD_ID };

  void executeOrchestratorSeatRequest(request, deps);
  await Bun.sleep(0);
  expect(recorded.deliveries).toHaveLength(1);
  const reviewer = ROLE_DEFAULTS.find((role) => role.id === "reviewer")!;
  const effort = reviewer.config.effort === "low" ? "high" : "low";
  saveRoleOverrides({ reviewer: { config: { ...reviewer.config, effort } } });

  const replay = await executeOrchestratorSeatRequest(request, deps);

  expect(replay.status).toBe(200);
  expect(recorded.deliveries).toHaveLength(2);
  expect(recorded.deliveries[1]).toEqual(recorded.deliveries[0]!);
});

test("a STILL-LIVE pending pre-spawn replay keeps the ORIGINAL engine and model", async () => {
  /* Runtime identity is frozen at designation (PR #916). A live pending intent
     is finished by its own key, so a retry naming a different engine/model must
     spawn the identity the seat already carries. */
  seedPendingLaunchIntent({
    clientRequestId: "req_00000001",
    launchId: "launch_live",
    engine: "claude",
    model: "opus",
  });
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: NEW_ID, path: null } };
    },
  });

  await executeOrchestratorSeatRequest({
    ...spawnRequest(),
    engine: "codex",
    model: "gpt-5.6-sol",
  }, deps);

  expect(recorded.spawns.map((body) => ({ engine: body.engine, model: body.model }))).toEqual([
    { engine: "claude", model: "opus" },
  ]);
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({ engine: "claude", model: "opus" });
});

test("rotation preserves the requested effort end to end into the successor spawn body", async () => {
  const { deps, recorded } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);

  const rotated = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00000030",
    effort: "medium",
  }, deps);

  expect(rotated.status).toBe(200);
  expect(recorded.spawns).toHaveLength(2);
  expect(recorded.spawns[1]).toMatchObject({ effort: "medium" });
});

test("rotation preserves the requested Codex speed end to end into the successor spawn body", async () => {
  const { deps, recorded } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);

  const rotated = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00000031",
    fast: true,
  }, deps);

  expect(rotated.status).toBe(200);
  expect(recorded.spawns).toHaveLength(2);
  expect(recorded.spawns[1]).toMatchObject({ fast: true });
});

test("rotation leaves the successor speed unset when the caller does not request one", async () => {
  const { deps, recorded } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);

  const rotated = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00000032",
  }, deps);

  expect(rotated.status).toBe(200);
  expect(recorded.spawns).toHaveLength(2);
  expect(recorded.spawns[1]).not.toHaveProperty("fast");
});

test("the stuck shape from #878: an errored pending intent no longer blocks rotation and stays readable in history", async () => {
  const { deps } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest("req_00000041"), deps);

  /* The attempt that used to wedge the project: a replacement whose spawn
     terminally failed. Since #1757 its error is terminalized on the spot; what
     this test still proves is that the evidence survives and the next rotation
     is not refused behind it. */
  const failing = dependencies({
    spawn: async () => ({ status: 409, body: { error: "spawn attempt conflicts with its original request" } }),
  });
  await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000042"), replaceIncumbent: true }, failing.deps);
  expect(orchestratorSeatFor("proj-a").history.at(-1)?.seat.intent.error).toBe("spawn attempt conflicts with its original request");

  const SUCCESSOR = "conversation_88888888-8888-4888-8888-888888888888";
  const rotating = dependencies({
    spawn: async () => ({ status: 200, body: { ok: true, conversationId: SUCCESSOR, path: "/tmp/successor.jsonl" } }),
  });
  const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00000043" }, rotating.deps);

  expect(rotated.status).toBe(200);
  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active?.conversationId).toBe(SUCCESSOR);
  expect(pending).toBeNull();
  /* Terminalized, not deleted: the wedged attempt's evidence survives. */
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({
    reason: "terminal_error",
    seat: { intent: { clientRequestId: "req_00000042", error: "spawn attempt conflicts with its original request" } },
  });
});

test("a pending intent whose accepted launch settled reconciles to the launched conversation and rotation proceeds", async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_00000050", launchId: "launch_42" });

  const SUCCESSOR = "conversation_99999999-9999-4999-8999-999999999999";
  const { deps } = dependencies({
    launchSettlement: ({ launchId, clientRequestId }) =>
      launchId === "launch_42" && clientRequestId === "req_00000050"
        ? { kind: "settled", conversationId: NEW_ID, path: "/tmp/new.jsonl", launchId: "launch_42" }
        : { kind: "unknown" },
    spawn: async () => ({ status: 200, body: { ok: true, conversationId: SUCCESSOR, path: "/tmp/successor.jsonl" } }),
  });

  const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00000051" }, deps);

  expect(rotated.status).toBe(200);
  /* The launch converged to its seat first; rotation then replaced it with a
     durable revocation, so lineage names the reconciled conversation. */
  expect(rotated.body.rotatedFrom).toMatchObject({ conversationId: NEW_ID });
  const { active, pending } = orchestratorSeatFor("proj-a");
  expect(active?.conversationId).toBe(SUCCESSOR);
  expect(pending).toBeNull();
  expect(activeOrchestratorSeats()).toHaveLength(1);
  expect(orchestratorRevocations()).toEqual([expect.objectContaining({ conversationId: NEW_ID, successorConversationId: SUCCESSOR })]);
});

test("replaying the accepting request's own key after its launch settled converges without spawning again", async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_00000050", launchId: "launch_42" });

  const { deps, recorded } = dependencies({
    launchSettlement: () => ({ kind: "settled", conversationId: NEW_ID, path: "/tmp/new.jsonl", launchId: "launch_42" }),
    spawn: async () => {
      throw new Error("a settled accepted launch must reconcile from durable state, never spawn again");
    },
  });

  const replay = await executeOrchestratorSeatRequest(spawnRequest("req_00000050"), deps);

  expect(replay.status).toBe(200);
  expect(replay.body).toMatchObject({ replayed: true, conversationId: NEW_ID });
  expect(recorded.spawns).toEqual([]);
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(NEW_ID);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
});

test("creator-death reconciliation restores seat metadata from the pending intent", async () => {
  seedPendingLaunchIntent({
    clientRequestId: "req_00000052",
    launchId: "launch_52",
    engine: "codex",
    model: "gpt-5.6-sol",
  });
  const { deps } = dependencies({
    launchSettlement: () => ({ kind: "settled", conversationId: NEW_ID, path: "/tmp/new.jsonl", launchId: "launch_52" }),
    spawn: async () => {
      throw new Error("a settled accepted launch must reconcile from durable state, never spawn again");
    },
  });

  const replay = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "own the board",
    clientRequestId: "req_00000052",
    cwd: "/tmp",
  }, deps);

  expect(replay).toMatchObject({ status: 200, body: { replayed: true, conversationId: NEW_ID } });
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({ engine: "codex", model: "gpt-5.6-sol" });
});

test("a legacy pending seat recovers runtime metadata from its launch settlement", async () => {
  seedPendingLaunchIntent({
    clientRequestId: "req_legacy_pending",
    launchId: "launch_legacy_pending",
    legacyRuntimeShape: true,
    legacyTelegramShape: true,
  });
  const { deps } = dependencies({
    launchSettlement: () => ({
      kind: "settled",
      conversationId: NEW_ID,
      path: "/tmp/new.jsonl",
      launchId: "launch_legacy_pending",
      engine: "codex",
      model: "gpt-5.6-sol",
    }),
  });

  const replay = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "own the board",
    clientRequestId: "req_legacy_pending",
    cwd: "/tmp",
  }, deps);

  expect(replay).toMatchObject({ status: 200, body: { replayed: true, conversationId: NEW_ID } });
  expect(orchestratorSeatFor("proj-a").active).toMatchObject({ engine: "codex", model: "gpt-5.6-sol" });
});

test("an unsettled legacy pending seat fails closed when runtime provenance is unavailable", async () => {
  seedPendingLaunchIntent({
    clientRequestId: "req_legacy_unknown",
    launchId: "launch_legacy_unknown",
    legacyRuntimeShape: true,
  });
  const { deps, recorded } = dependencies();

  const replay = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "own the board",
    clientRequestId: "req_legacy_unknown",
    engine: "codex",
    model: "gpt-5.6-sol",
    cwd: "/tmp",
  }, deps);

  expect(replay).toMatchObject({
    status: 409,
    body: { code: "legacy_runtime_identity_unavailable" },
  });
  expect(recorded.spawns).toEqual([]);
  expect(orchestratorSeatFor("proj-a").history.at(-1)?.seat.intent.error).toContain("runtime identity");
});

test("a pending intent whose launch terminally failed records the failure and stops blocking a fresh designation", async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_00000050", launchId: "launch_42" });

  const { deps } = dependencies({
    launchSettlement: () => ({ kind: "failed", error: "launch exited before a transcript materialized" }),
  });

  const result = await executeOrchestratorSeatRequest(spawnRequest("req_00000052"), deps);

  expect(result.status).toBe(200);
  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active?.conversationId).toBe(NEW_ID);
  expect(pending).toBeNull();
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({
    reason: "terminal_error",
    seat: { intent: { clientRequestId: "req_00000050", launchId: "launch_42", error: "launch exited before a transcript materialized" } },
  });
});

test("an unsettled accepted launch still returns 409 seat_intent_in_progress for a different key", async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_00000050", launchId: "launch_42" });

  const { deps, recorded } = dependencies({
    launchSettlement: () => ({ kind: "unknown" }),
  });

  const blocked = await executeOrchestratorSeatRequest(spawnRequest("req_00000053"), deps);

  expect(blocked).toMatchObject({ status: 409, body: { code: "seat_intent_in_progress", admission: "refused" } });
  expect(recorded.spawns).toEqual([]);
  expect(orchestratorSeatFor("proj-a").pending?.intent.clientRequestId).toBe("req_00000050");
});

test("a launch hold supplies refusal evidence for a fresh key while an admitted replay stays inconclusive", async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_admitted_hold", launchId: "accepted-launch", engine: "claude", model: "opus" });
  writeDrain(drainFile(), { id: "fixture-hold", target: "fixture-release", since: AT, until: Date.now() + 60_000 });
  const { deps, recorded } = dependencies();
  const replay = await executeOrchestratorSeatRequest(spawnRequest("req_admitted_hold"), deps, null, { autonomous: true });
  expect(replay).toMatchObject({ status: 409, body: { code: "launch_held_for_update" } });
  expect(replay.body).not.toHaveProperty("admission");
  const fresh = await executeOrchestratorSeatRequest(spawnRequest("req_fresh_hold"), deps, null, { autonomous: true });
  expect(fresh).toMatchObject({ status: 409, body: { code: "launch_held_for_update", admission: "refused" } });
  expect(recorded.spawns).toEqual([]);
  expect(orchestratorSeatFor("proj-a").pending?.intent.launchId).toBe("accepted-launch");
});

test("validation refuses a missing project, empty mandate, and malformed request id", async () => {
  const { deps } = dependencies();
  expect((await executeOrchestratorSeatRequest({ mandate: "m", clientRequestId: "req_00000007" }, deps)).status).toBe(400);
  expect((await executeOrchestratorSeatRequest({ project: "proj-a", mandate: "  ", clientRequestId: "req_00000007" }, deps)).status).toBe(400);
  expect((await executeOrchestratorSeatRequest({ project: "proj-a", mandate: "m", clientRequestId: "no" }, deps)).status).toBe(400);
});

test("spawn-mode seat creation rejects an explicit model outside the engine catalog before intent or spawn", async () => {
  const { deps, recorded } = dependencies();
  const result = await executeOrchestratorSeatRequest({
    ...spawnRequest(),
    engine: "codex",
    model: "gpt-5.6-codex",
  }, deps);

  expect(result).toEqual({
    status: 400,
    body: { error: "invalid codex model id \"gpt-5.6-codex\"; valid codex model ids: gpt-6.2-sol, gpt-6.2-astra, gpt-6-astra, gpt-6.1-sol, gpt-6-sol, gpt-6-luna, gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna", admission: "refused" },
  });
  expect(recorded.spawns).toEqual([]);
  expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: null, pending: null });
});

/* Issue #903: a spawn falling back to the server's own working directory
   minted seats in /app — outside every scanner root — that held authority
   while permanently inert. */
test("spawn mode without a cwd fails closed instead of inheriting the server process directory", async () => {
  const previous = process.env.LLV_ORCHESTRATOR_CWD;
  delete process.env.LLV_ORCHESTRATOR_CWD;
  try {
    const { deps, recorded } = dependencies();
    const request: Record<string, unknown> = { ...spawnRequest("req_00000201") };
    delete request.cwd;
    const result = await executeOrchestratorSeatRequest(request, deps);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("cwd_unresolved");
    expect(result.body.admission).toBe("refused");
    /* A newcomer reads this in the panel; an environment variable of the
       server process is not something they can set (#2167). */
    expect(String(result.body.error)).not.toContain("LLV_ORCHESTRATOR_CWD");
    expect(String(result.body.error)).toContain("folder");
    expect(recorded.spawns).toHaveLength(0);
    expect(orchestratorSeatFor("proj-a").active).toBeNull();
  } finally {
    if (previous === undefined) delete process.env.LLV_ORCHESTRATOR_CWD;
    else process.env.LLV_ORCHESTRATOR_CWD = previous;
  }
});

/* #2167: "Create orchestrator" pressed right after "Create project" reached the
   seat with no cwd (the panel's files feed had not caught up) and nothing on
   the server knew the folder, because a new project has no conversation yet.
   The root "Create project" recorded is that folder. */
test("a project created seconds ago designates in the folder Create project recorded (#2167)", async () => {
  const previous = process.env.LLV_ORCHESTRATOR_CWD;
  delete process.env.LLV_ORCHESTRATOR_CWD;
  try {
    const { createManualProject } = await import("@/lib/projects/curation");
    const folder = path.join(sandbox, "Projects", "atlas");
    fs.mkdirSync(folder, { recursive: true });
    const created = createManualProject("Atlas", folder, new Set(), { allowedRoots: [path.join(sandbox, "Projects")] });
    if (!created.ok) throw new Error(`project was not created: ${created.code}`);
    const { deps, recorded } = dependencies({ projectRoot: productionSeatCommandDependencies.projectRoot });

    const result = await executeOrchestratorSeatRequest({
      project: created.entry.project,
      mandate: "own the board",
      clientRequestId: "req_00002167",
      engine: "claude",
      model: "opus",
    }, deps);

    expect(result.status).toBe(200);
    expect(recorded.spawns).toHaveLength(1);
    expect(recorded.spawns[0]).toMatchObject({ cwd: fs.realpathSync(folder), project: created.entry.project });
  } finally {
    if (previous === undefined) delete process.env.LLV_ORCHESTRATOR_CWD;
    else process.env.LLV_ORCHESTRATOR_CWD = previous;
  }
});

test("a recorded root that no longer exists is not a cwd: the designation still fails closed", async () => {
  const previous = process.env.LLV_ORCHESTRATOR_CWD;
  delete process.env.LLV_ORCHESTRATOR_CWD;
  try {
    const { createManualProject } = await import("@/lib/projects/curation");
    const folder = path.join(sandbox, "Projects", "gone");
    fs.mkdirSync(folder, { recursive: true });
    const created = createManualProject("Gone", folder, new Set(), { allowedRoots: [path.join(sandbox, "Projects")] });
    if (!created.ok) throw new Error(`project was not created: ${created.code}`);
    fs.rmSync(folder, { recursive: true, force: true });
    const { deps, recorded } = dependencies({ projectRoot: productionSeatCommandDependencies.projectRoot });

    const result = await executeOrchestratorSeatRequest({
      project: created.entry.project,
      mandate: "own the board",
      clientRequestId: "req_00002168",
      engine: "claude",
      model: "opus",
    }, deps);

    expect(result.status).toBe(400);
    expect(result.body.code).toBe("cwd_unresolved");
    expect(recorded.spawns).toHaveLength(0);
  } finally {
    if (previous === undefined) delete process.env.LLV_ORCHESTRATOR_CWD;
    else process.env.LLV_ORCHESTRATOR_CWD = previous;
  }
});

/* #2167 (B7): with nobody signed in and no folder known, the newcomer was told
   about the folder first and learned about the sign-in only on a later try. */
test("a signed-out engine is reported before an unresolvable cwd, and nothing is spawned", async () => {
  const previous = process.env.LLV_ORCHESTRATOR_CWD;
  delete process.env.LLV_ORCHESTRATOR_CWD;
  try {
    const asked: string[] = [];
    const { deps, recorded } = dependencies({
      engineReadiness: (engine, project) => { asked.push(`${engine}:${project}`); return "signed-out"; },
      projectRoot: () => null,
    });
    const request: Record<string, unknown> = { ...spawnRequest("req_00002169") };
    delete request.cwd;

    const result = await executeOrchestratorSeatRequest(request, deps);

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "ENGINE_NOT_CONNECTED", admission: "refused", details: { engine: "claude", role: "orchestrator", reason: "signed-out" } });
    expect(String(result.body.error)).toContain("no Claude account is signed in");
    expect(asked).toEqual(["claude:proj-a"]);
    expect(recorded.spawns).toHaveLength(0);
    // The terminal intent the panel reads back carries the same words.
    expect((result.body.seat as OrchestratorSeat | null)?.intent.error).toBe(String(result.body.error));
    expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: null, pending: null });
  } finally {
    if (previous === undefined) delete process.env.LLV_ORCHESTRATOR_CWD;
    else process.env.LLV_ORCHESTRATOR_CWD = previous;
  }
});

test("a connected engine goes on to the launch with the cwd it was given", async () => {
  const { deps, recorded } = dependencies({ engineReadiness: () => "connected" });
  const result = await executeOrchestratorSeatRequest(spawnRequest("req_00002170"), deps);
  expect(result.status).toBe(200);
  expect(recorded.spawns[0]).toMatchObject({ cwd: "/tmp" });
});

test("spawn mode without a cwd honors the operator override", async () => {
  const previous = process.env.LLV_ORCHESTRATOR_CWD;
  process.env.LLV_ORCHESTRATOR_CWD = "/operator/checkout";
  try {
    const { deps, recorded } = dependencies();
    const request: Record<string, unknown> = { ...spawnRequest("req_00000202") };
    delete request.cwd;
    const result = await executeOrchestratorSeatRequest(request, deps);
    expect(result.status).toBe(200);
    expect(recorded.spawns[0]).toMatchObject({ cwd: "/operator/checkout" });
  } finally {
    if (previous === undefined) delete process.env.LLV_ORCHESTRATOR_CWD;
    else process.env.LLV_ORCHESTRATOR_CWD = previous;
  }
});

test("rotation without a cwd continues in the predecessor's checkout", async () => {
  const previous = process.env.LLV_ORCHESTRATOR_CWD;
  delete process.env.LLV_ORCHESTRATOR_CWD;
  try {
    const { deps, recorded } = dependencies();
    const seeded = await executeOrchestratorSeatRequest(spawnRequest("req_00000203"), deps);
    expect(seeded.status).toBe(200);
    const rotated = await executeOrchestratorRotation({
      project: "proj-a",
      clientRequestId: "req_00000204",
    }, deps);
    expect(rotated.status).toBe(200);
    expect(recorded.spawns).toHaveLength(2);
    expect(recorded.spawns[1]).toMatchObject({ cwd: "/workspace" });
  } finally {
    if (previous === undefined) delete process.env.LLV_ORCHESTRATOR_CWD;
    else process.env.LLV_ORCHESTRATOR_CWD = previous;
  }
});

test("rotation rejects an explicit successor model outside the engine catalog before spawning", async () => {
  const { deps, recorded } = dependencies();
  expect((await executeOrchestratorSeatRequest(spawnRequest("req_00000205"), deps)).status).toBe(200);

  const rotated = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00000206",
    engine: "claude",
    model: "claude-fable-5",
  }, deps);

  expect(rotated.status).toBe(400);
  expect(rotated.body.error).toBe("invalid claude model id \"claude-fable-5\"; valid claude model ids: opus, fable, sonnet, claude-sonnet-5-5, haiku");
  expect(recorded.spawns).toHaveLength(1);
  expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: { conversationId: NEW_ID }, pending: null });
});

/* Issue #1067: rotation used to append a fresh handoff to the incumbent's FULL
   mandate, so handoffs stacked verbatim until the designation crossed the
   32000-byte structured envelope and died pending forever. Everything below
   pins the bounded composition that replaced it. */

/** Invented conversation ids, assembled from parts so no id-shaped literal
    enters a public artifact. */
const successorId = (index: number): string =>
  `conversation_${"5".repeat(8)}-${"5".repeat(4)}-4${"5".repeat(3)}-8${"5".repeat(3)}-${String(index).padStart(12, "0")}`;

const handoffToken = (index: number): string => `handoff-note-${String(index).padStart(2, "0")}`;

/** One prior handoff section in the exact shape rotation writes them. */
function handoffSection(index: number): string {
  return [
    HANDOFF_HEADING,
    `You are replacing orchestrator conversation ${OLD_ID} for project proj-a. Its manager authority is revoked.`,
    "No open board tasks are recorded for this project.",
    `Notes from the caller:\n${handoffToken(index)}`,
  ].join("\n\n");
}

function stackedMandate(core: string, count: number): string {
  return [core, ...Array.from({ length: count }, (_, index) => handoffSection(index + 1))].join("\n\n");
}

/** The core size that leaves exactly `reserveBytes` for the handoff once the
    scaffold and everything delivery appends are accounted for. */
function trimBandCoreBytes(reserveBytes: number): number {
  const role = resolveSpawnRole({ role: "orchestrator", roleParams: { mode: "standard" } });
  const scaffold = role.ok && role.value ? Buffer.byteLength(`${role.value.scaffold}\n\n`, "utf8") : 0;
  return MAX_STRUCTURED_TEXT_BYTES - scaffold - Buffer.byteLength(orchestratorMandateForDelivery(""), "utf8") - reserveBytes;
}

/** What spawn mode actually asserts against the envelope: the orchestrator
    role scaffold, a blank line, and the mandate. */
function launchBytes(prompt: string): number {
  const role = resolveSpawnRole({ role: "orchestrator", roleParams: { mode: "standard" } });
  const scaffold = role.ok && role.value ? role.value.scaffold : "";
  return Buffer.byteLength(`${scaffold}\n\n${prompt}`, "utf8");
}

function historySection(mandate: string): string {
  const start = mandate.indexOf(HISTORY_HEADING);
  if (start < 0) return "";
  const end = mandate.indexOf(HANDOFF_HEADING, start);
  return mandate.slice(start, end < 0 ? undefined : end).trim();
}

async function seatIncumbent(mandate: string, clientRequestId: string): Promise<void> {
  const { deps } = dependencies();
  const seeded = await executeOrchestratorSeatRequest({ ...spawnRequest(clientRequestId), mandate }, deps);
  expect(seeded.status).toBe(200);
}

/* Keep a minimal nonempty digest and drop oversized digests within the
   delivered envelope. The default mandate's own text also consumes room. */
test.each([{ historyBytes: 1, dropped: false }, { historyBytes: 400, dropped: false }, { historyBytes: 900, dropped: true }, { historyBytes: 2_000, dropped: true }])("a default mandate rotation bounds $historyBytes bytes of history", async ({ historyBytes, dropped }) => {
  await seatIncumbent(stackedMandate(ORCHESTRATOR_SYSTEM_PROMPT, 1), "req_00002301");
  const prompts: string[] = [];
  const { deps } = dependencies({
    spawn: async (body) => {
      prompts.push(String(body.prompt));
      return { status: 200, body: { ok: true, conversationId: successorId(2301), path: "/tmp/successor.jsonl" } };
    },
    summarizeHandoffs: async () => ({ kind: "digest", text: "d".repeat(historyBytes) }),
  });
  const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00002302" }, deps);

  expect(rotated.status).toBe(200);
  expect((rotated.body.handoff as { historyDropped?: boolean }).historyDropped).toBe(dropped);
  if (dropped) {
    expect(historySection(prompts[0]!)).toBe("");
    expect(await readHandoffFiles("proj-a", prompts[0]!)).toContain("d".repeat(historyBytes));
  } else expect(historySection(prompts[0]!)).toContain("d".repeat(historyBytes));
  expect(prompts[0]).toContain(`"conversationId":"${NEW_ID}"`);
  // #5490: the pending designation takes the room the 900-byte history had inline.
  expect(prompts[0]).toContain('"designation":"req_00002302"');
  expect(launchBytes(prompts[0]!)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES);
});

test("AC1: three stacked handoffs compact into ONE rotation history section", async () => {
  const core = "own the board";
  await seatIncumbent(stackedMandate(core, 3), "req_00001001");

  const successor = successorId(1);
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successor, path: "/tmp/successor.jsonl" } };
    },
    summarizeHandoffs: async (request) => {
      recorded.digests.push(request);
      return { kind: "digest", text: "Decisions:\n- kept the digest token" };
    },
  });

  const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001002", mandate: stackedMandate(core, 3) }, deps);

  expect(rotated.status).toBe(200);
  const prompt = String(recorded.spawns[0]!.prompt);
  expect(prompt).toStartWith(core);
  /* Exactly one of each section, and the stacked bodies are gone. */
  expect(prompt.split(HISTORY_HEADING)).toHaveLength(2);
  expect(prompt.split(HANDOFF_HEADING)).toHaveLength(2);
  expect(prompt).toContain("kept the digest token");
  for (const index of [1, 2, 3]) expect(prompt).not.toContain(handoffToken(index));
  /* The summarizer saw every prior handoff and the predecessor's transcript. */
  expect(recorded.digests).toHaveLength(1);
  expect(recorded.digests[0]).toMatchObject({
    project: "proj-a",
    priorHistory: null,
    predecessor: { path: "/tmp/3333.jsonl", engine: "claude" },
  });
  expect(recorded.digests[0]!.priorHandoffs).toHaveLength(3);
  /* The STORED successor mandate has the same shape, so the next rotation
     starts from a compact base rather than a growing one. */
  const stored = orchestratorSeatFor("proj-a").active!.mandate;
  expect(stored.split(HISTORY_HEADING)).toHaveLength(2);
  expect(stored.split(HANDOFF_HEADING)).toHaveLength(2);
  expect(rotated.body.handoff).toMatchObject({ history: "digest", reason: null, historyDropped: false });
});

test("AC1: the desktop draft's explicit stacked mandate compacts the same way", async () => {
  const core = "own the board";
  await seatIncumbent("own the board", "req_00001005");

  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(2), path: "/tmp/successor.jsonl" } };
    },
    summarizeHandoffs: async (request) => {
      recorded.digests.push(request);
      return { kind: "digest", text: "Decisions:\n- digest from the posted draft" };
    },
  });

  /* The rotate draft prefills its textarea from the stored mandate, so the
     stacked text usually arrives in the REQUEST, not from the store. */
  const rotated = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00001006",
    mandate: stackedMandate(core, 3),
  }, deps);

  expect(rotated.status).toBe(200);
  const prompt = String(recorded.spawns[0]!.prompt);
  expect(prompt).toStartWith(core);
  expect(prompt.split(HISTORY_HEADING)).toHaveLength(2);
  expect(prompt.split(HANDOFF_HEADING)).toHaveLength(2);
  expect(prompt).toContain("digest from the posted draft");
  for (const index of [1, 2, 3]) expect(prompt).not.toContain(handoffToken(index));
  expect(recorded.digests[0]!.priorHandoffs).toHaveLength(3);
});

test("AC1: a second rotation feeds the previous digest and only the newest handoff to the summarizer", async () => {
  await seatIncumbent(stackedMandate("own the board", 2), "req_00001010");

  const first = dependencies({
    spawn: async () => ({ status: 200, body: { ok: true, conversationId: successorId(3), path: "/tmp/successor-1.jsonl" } }),
    summarizeHandoffs: async () => ({ kind: "digest", text: "Decisions:\n- first generation digest" }),
  });
  expect((await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001011" }, first.deps)).status).toBe(200);

  const second = dependencies({
    spawn: async () => ({ status: 200, body: { ok: true, conversationId: successorId(4), path: "/tmp/successor-2.jsonl" } }),
    summarizeHandoffs: async (request) => {
      second.recorded.digests.push(request);
      return { kind: "digest", text: "Decisions:\n- second generation digest" };
    },
  });
  const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001012" }, second.deps);

  expect(rotated.status).toBe(200);
  expect(second.recorded.digests).toHaveLength(1);
  expect(second.recorded.digests[0]!.priorHistory).toContain("first generation digest");
  /* Only the previous rotation's own handoff is left to summarize — the older
     ones live inside the digest now. */
  expect(second.recorded.digests[0]!.priorHandoffs).toHaveLength(1);
});

test("AC1: a first rotation renders no history section and never calls the summarizer", async () => {
  await seatIncumbent("own the board", "req_00001015");

  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(5), path: "/tmp/successor.jsonl" } };
    },
  });
  const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001016" }, deps);

  expect(rotated.status).toBe(200);
  expect(recorded.digests).toEqual([]);
  expect(String(recorded.spawns[0]!.prompt)).not.toContain(HISTORY_HEADING);
  expect(rotated.body.handoff).toMatchObject({ history: "none", reason: null, historyDropped: false });
});

test("AC3: a failed summarizer falls back to the latest two handoffs, verbatim and within budget", async () => {
  await seatIncumbent(stackedMandate("own the board", 4), "req_00001020");

  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(6), path: "/tmp/successor.jsonl" } };
    },
    summarizeHandoffs: async () => ({ kind: "fallback", reason: "timeout" }),
  });

  const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001021", mandate: stackedMandate("own the board", 4) }, deps);

  expect(rotated.status).toBe(200);
  const prompt = String(recorded.spawns[0]!.prompt);
  expect(prompt).toContain(handoffToken(4));
  expect(prompt).toContain(handoffToken(3));
  expect(prompt).not.toContain(handoffToken(1));
  expect(prompt).not.toContain(handoffToken(2));
  expect(prompt.split(HISTORY_HEADING)).toHaveLength(2);
  expect(prompt.split(HANDOFF_HEADING)).toHaveLength(2);
  expect(Buffer.byteLength(historySection(prompt), "utf8"))
    .toBeLessThanOrEqual(HISTORY_BUDGET_BYTES + Buffer.byteLength(`${HISTORY_HEADING}\n`, "utf8"));
  expect(rotated.body.handoff).toMatchObject({ history: "fallback", reason: "timeout", historyDropped: false });
});

/* #5490: each successor is told to ask about its own request. That request is
   over for the next one, which would be told `abandoned` and end its turn. */
test.each([
  ["the default mandate", undefined, undefined],
  ["the stored mandate posted back", "own the board", undefined],
  ["a mandate that only fits as a link", "c".repeat(MAX_STRUCTURED_TEXT_BYTES), "link-only"],
] as const)("rotations in a row with a failing summarizer quote no earlier pending designation: %s", async (_name, core, mode) => {
  const project = "proj-a";
  await seatIncumbent("own the board", "req_wait_seed");
  const { deps, recorded } = dependencies({
    spawn: async body => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(900 + recorded.spawns.length), path: "/tmp/successor.jsonl" } };
    },
    summarizeHandoffs: async request => {
      recorded.digests.push(request);
      return { kind: "fallback", reason: "timeout" };
    },
  });
  const rotate = async (clientRequestId: string, mandate: string | undefined, handoffNotes: string) => {
    const rotated = await executeOrchestratorRotation({ project, clientRequestId, handoffNotes, ...(mandate ? { mandate } : {}) }, deps);
    expect(rotated.status).toBe(200);
    const prompt = String(recorded.spawns.at(-1)!.prompt);
    const files = await readHandoffFiles(project, prompt);
    // Its own request, once, inline.
    expect(prompt.split(`"designation":"${clientRequestId}"`)).toHaveLength(2);
    expect(prompt.split("Your designation is pending")).toHaveLength(2);
    expect(launchBytes(prompt)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES);
    return { mandate: orchestratorSeatFor(project).active!.mandate, everything: [prompt, ...files].join("\n"), files };
  };
  const first = await rotate("req_wait_first", core, "Lane 7 waits for review.");
  expect(orchestratorSeatFor(project).active?.linkedRotation).toBe(mode);
  const second = await rotate("req_wait_second", core && first.mandate, "Lane 8 is merged.");
  const third = await rotate("req_wait_third", core && second.mandate, "Lane 9 is parked.");

  // Whatever the earlier handoff said besides is quoted word for word.
  const end = mode ? "Read the complete mandate, rules and handoff before acting." : "Lane 7 waits for review.";
  const [, designation, rest] = new RegExp(`^([^\\n]+)\\n\\n([^]*${end})`).exec(first.mandate.split(`${HANDOFF_HEADING}\n\n`)[1]!)!;
  expect(designation).toStartWith("Your designation is pending");
  expect(second.everything).toMatch(/- Earlier handoff\n|### Earlier handoff\n/);
  expect(second.everything).toContain(rest!);
  expect(second.everything).not.toContain("req_wait_first");
  for (const spent of ["req_wait_first", "req_wait_second"]) expect(third.everything).not.toContain(spent);
  // Nor does the summarizer get to repeat it.
  expect(recorded.digests).toHaveLength(2);
  expect(JSON.stringify(recorded.digests)).not.toContain("designation is pending");
  // The file an earlier link still opens is no way back to the spent request either.
  expect([...first.files, ...second.files].join("\n")).not.toContain("req_wait_");
});

test("AC3: a throwing summarizer never blocks the rotation", async () => {
  await seatIncumbent(stackedMandate("own the board", 2), "req_00001025");

  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(7), path: "/tmp/successor.jsonl" } };
    },
    summarizeHandoffs: async () => { throw new Error("headless runner is unreachable"); },
  });

  const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001026", mandate: stackedMandate("own the board", 2) }, deps);

  expect(rotated.status).toBe(200);
  expect(rotated.body.handoff).toMatchObject({ history: "fallback", reason: "error" });
  expect(String(recorded.spawns[0]!.prompt)).toContain(handoffToken(2));
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(successorId(7));
});

test("AC4: an oversized mandate is refused with an actionable 413 before any intent exists", async () => {
  const { deps, recorded } = dependencies();
  const oversized = "x".repeat(MAX_STRUCTURED_TEXT_BYTES);

  const spawnMode = await executeOrchestratorSeatRequest({ ...spawnRequest("req_00001030"), mandate: oversized }, deps);

  expect(spawnMode.status).toBe(413);
  expect(spawnMode.body).toMatchObject({ code: "mandate_too_large", bound: MAX_STRUCTURED_TEXT_BYTES });
  expect(Number(spawnMode.body.overhead)).toBeGreaterThan(0);
  expect(Number(spawnMode.body.excess))
    .toBe(Number(spawnMode.body.bytes) + Number(spawnMode.body.overhead) - MAX_STRUCTURED_TEXT_BYTES);
  expect(String(spawnMode.body.error)).toContain("shorten the mandate by at least");
  /* Nothing was attempted and nothing is pending: the mandate never became a
     durable intent that would fail delivery on every retry. */
  expect(recorded.spawns).toEqual([]);
  expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: null, pending: null });

  const existingMode = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: oversized,
    clientRequestId: "req_00001031",
    conversationId: OLD_ID,
  }, deps);

  /* Existing-mode delivery asserts the text alone, so it carries no overhead. */
  expect(existingMode.status).toBe(413);
  expect(existingMode.body).toMatchObject({ code: "mandate_too_large", overhead: 0 });
  expect(recorded.deliveries).toEqual([]);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
});

test("rotation delivers the inline boundary verbatim and links the first longer note", async () => {
  await seatIncumbent("own the board", "req_notes_inline_seed");
  const { deps, recorded } = dependencies({
    spawn: async body => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(710 + recorded.spawns.length), path: null } };
    },
  });
  const rotate = (handoffNotes: string, clientRequestId: string) =>
    executeOrchestratorRotation({ project: "proj-a", mandate: "own the board", clientRequestId, handoffNotes }, deps);
  const notes = "  First line\r\n".padEnd(1_996, "ї") + "end ";
  expect((await rotate(notes, "req_notes_inline")).status).toBe(200);
  const inline = String(recorded.spawns[0]!.prompt);
  expect(inline).toContain(notes);
  expect(inline).not.toContain("full text: ");
  expect((await rotate(notes + "!", "req_notes_linked")).status).toBe(200);
  const file = /^full text: (.+)$/m.exec(String(recorded.spawns[1]!.prompt))![1]!;
  expect(fs.readFileSync(file)).toEqual(Buffer.from(notes + "!"));
});

test("rotation preserves the original notes beyond the launch envelope and across the next epoch", async () => {
  await seatIncumbent("own the board", "req_notes_seed");
  const notes = "  Read this first.\r\n## Next\n" + "🧭ї ".repeat(10_000) + "end  \n";
  const { deps, recorded } = dependencies({
    spawn: async body => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(700 + recorded.spawns.length), path: null } };
    },
  });
  const rotate = (handoffNotes: string, clientRequestId: string) =>
    executeOrchestratorRotation({ project: "proj-a", clientRequestId, handoffNotes }, deps);
  expect((await rotate(notes, "req_notes_long")).status).toBe(200);
  const prompt = String(recorded.spawns[0]!.prompt);
  expect(prompt).toContain(notes.slice(0, 20));
  expect(launchBytes(prompt)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES);
  const file = /^full text: (.+)$/m.exec(prompt)?.[1];
  expect(path.dirname(file!)).toBe(path.join(sandbox, "seat-text"));
  expect(fs.readFileSync(file!)).toEqual(Buffer.from(notes));
  const short = "  Follow up\r\n## Rotation history\nKeep this heading.  ";
  expect((await rotate(short, "req_notes_short")).status).toBe(200);
  expect(String(recorded.spawns[1]!.prompt)).toContain(short);
  expect(fs.readFileSync(file!)).toEqual(Buffer.from(notes));
});

test("rotation cannot publish a link when the original cannot be saved", async () => {
  await seatIncumbent("own the board", "req_notes_seed");
  fs.writeFileSync(path.join(sandbox, "seat-text"), "blocked");
  const { deps, recorded } = dependencies();
  const result = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_notes_blocked",
    handoffNotes: "long".repeat(900) }, deps);
  expect(result.body.code).toBe("rotation_failed");
  expect(recorded.spawns).toHaveLength(0);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
});

test("rotation freezes the linked role table before launch and replays it after a registry edit", async () => {
  const project = "proj-a";
  await seatIncumbent("own the board", "req_rules_seed");
  const roles = loadRoleDefinitionsOrDefaults(project);
  const table = orchestratorRoleTable(roles);
  const room = MAX_STRUCTURED_TEXT_BYTES - launchBytes(orchestratorMandateForDelivery("", roles));
  const core = "c".repeat(room + 1);
  expect(launchBytes(orchestratorMandateForDelivery(core, roles))).toBe(MAX_STRUCTURED_TEXT_BYTES + 1);
  const request = { project, clientRequestId: "req_rules_rotation", mandate: core };
  const prompts: string[] = [];
  const { deps } = dependencies({
    spawn: async body => {
      prompts.push(String(body.prompt));
      if (prompts.length === 1) return { status: 409, body: { code: "AUTO_UPDATE_DRAIN" } };
      return { status: 200, body: { ok: true, conversationId: successorId(81) } };
    },
  });
  expect((await executeOrchestratorRotation(request, deps)).body.code).toBe("launch_held_for_update");
  const pending = orchestratorSeatFor(project).pending!;
  const file = handoffTextPath(project, table);
  expect(pending.roleTable).toContain(file);
  expect(prompts[0]).toContain(file);
  expect(prompts[0]).toStartWith(core);
  expect(launchBytes(prompts[0]!)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES - 128);
  expect(fs.readFileSync(file, "utf8")).toBe(table);
  expect(await readSeatText("proj-b", file, 0)).toBeNull();
  const builder = ROLE_DEFAULTS.find(role => role.id === "builder")!;
  saveRoleOverrides({ builder: { config: { ...builder.config, effort: builder.config.effort === "low" ? "high" : "low" } } });
  expect(orchestratorRoleTable(loadRoleDefinitionsOrDefaults(project))).not.toBe(table);
  expect((await executeOrchestratorRotation(request, deps)).status).toBe(200);
  expect(prompts).toEqual([prompts[0]!, prompts[0]!]);
  expect(orchestratorSeatFor(project).active?.roleTable).toBe(pending.roleTable);
});

async function readLinkedText(project: string, file: string): Promise<string> {
  let full = "";
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await readSeatText(project, file, offset);
    if (!page) throw new Error("unreadable linked rotation");
    full += page.text;
    offset = page.nextByteOffset;
  }
  return full;
}

function readHandoffFiles(project: string, prompt: string): Promise<string[]> {
  return Promise.all([...prompt.matchAll(/^full text: (.+)$/gm)].map(match => readLinkedText(project, match[1]!)));
}

test("rotation budgets only the core when reporting excess bytes with a large scaffold", async () => {
  const project = "proj-a";
  await seatIncumbent("seed", "req_scaffold_seed");
  saveRoleOverrides({ orchestrator: { promptScaffold: "界".repeat(11_000) } });
  const { deps, recorded } = dependencies();
  const refused = await executeOrchestratorRotation({ project, clientRequestId: "req_scaffold_refuse",
    mandate: "界".repeat(10_667) }, deps);
  expect(refused.status).toBe(413);
  expect(refused.body).toMatchObject({ code: "mandate_too_large", bytes: 32_001, overhead: 0, excess: 1 });
  expect(refused.body.error).toContain("core mandate");
  expect(recorded.spawns).toHaveLength(0);
  expect(orchestratorSeatFor(project).pending).toBeNull();
});

test.each([
  { count: 10_000, automatic: true },
  { count: 11_000, automatic: false },
  { count: 10_000, automatic: false },
])("rotation budgets a $count-character scaffold and replays the frozen file (automatic $automatic)", async ({ count, automatic }) => {
  const project = "proj-a";
  await seatIncumbent("seed", "req_scaffold_seed");
  saveRoleOverrides({ orchestrator: { promptScaffold: "界".repeat(count) } });
  const request = { project, clientRequestId: "req_scaffold_rotate", ...(automatic ? {} : { mandate: "own the board" }) };
  const roles = loadRoleDefinitionsOrDefaults(project);
  const role = resolveSpawnRole({ role: "orchestrator", roleParams: { mode: "standard" }, project });
  if (!role.ok || !role.value) throw new Error("missing spawn role");
  const rules = roleSpawnPrompt(role.value, "");
  const fences = roleFenceBlock(roles.find(row => row.id === "orchestrator")!).trimStart();
  const launches: string[] = [];
  const { deps } = dependencies({
    spawn: async (body, _, admission) => {
      const current = resolveSpawnRole(body);
      if (!current.ok || !current.value) throw new Error("missing replay role");
      launches.push(roleSpawnPrompt(current.value, String(body.prompt), admission?.seatRulesInFile));
      if (launches.length === 1) return { status: 409, body: { code: "AUTO_UPDATE_DRAIN" } };
      return { status: 200, body: { ok: true, conversationId: successorId(83) } };
    },
  });
  expect((await executeOrchestratorRotation(request, deps)).body.code).toBe("launch_held_for_update");
  expect(orchestratorSeatFor(project).pending?.linkedRotation).toBe("file");
  expect(Buffer.byteLength(launches[0]!)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES - 128);
  expect(launches[0]).toStartWith(fences);
  expect(launches[0]).toContain('"designation":"req_scaffold_rotate"');
  const file = /^full text: (.+)$/m.exec(launches[0]!)![1]!;
  const full = await readLinkedText(project, file);
  expect(full).toContain(rules);
  expect(full).toContain(orchestratorMandateForDelivery(request.mandate ?? ORCHESTRATOR_SYSTEM_PROMPT, roles));
  saveRoleOverrides({ orchestrator: { promptScaffold: "replacement" } });
  expect((await executeOrchestratorRotation(request, deps)).status).toBe(200);
  expect(launches).toEqual([launches[0]!, launches[0]!]);
  expect(orchestratorSeatFor(project).active?.linkedRotation).toBe("file");
  expect(await readLinkedText(project, file)).toBe(full);
});

test("rotation with long notes and a full digest retains the complete readable predecessor instructions", async () => {
  const project = "proj-a";
  await seatIncumbent("seed", "req_header_seed");
  const history = "d".repeat(HISTORY_BUDGET_BYTES);
  const notes = "n".repeat(2_001);
  const prompts: string[] = [];
  const { deps } = dependencies({
    spawn: async body => {
      prompts.push(String(body.prompt));
      return { status: 200, body: { ok: true, conversationId: successorId(84 + prompts.length) } };
    },
    summarizeHandoffs: async () => ({ kind: "digest", text: history }),
  });
  expect((await executeOrchestratorRotation({ project, clientRequestId: "req_header_reference" }, deps)).status).toBe(200);
  // The pending designation opens the handoff and names its own request, so only the rest may move to a file.
  const [designation, ...instructions] = prompts[0]!.split(HANDOFF_HEADING)[1]!.split(HANDOFF_BOARD_REPORT_POINTER)[0]!.trim().split("\n\n");
  expect(designation).toContain('"designation":"req_header_reference"');
  const header = instructions.join("\n\n").replaceAll(NEW_ID, successorId(85));
  expect(header).toContain(successorId(85));
  const result = await executeOrchestratorRotation({ project, clientRequestId: "req_header_overflow", handoffNotes: notes }, deps);
  expect(result.status).toBe(200);
  expect(launchBytes(prompts[1]!)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES - 128);
  expect(prompts[1]).toContain('"designation":"req_header_overflow"');
  const files = await readHandoffFiles(project, prompts[1]!);
  expect(files).toContain(notes);
  expect(files).toContain(history);
  expect([prompts[1], ...files].some(text => text?.includes(header))).toBe(true);
});

test.each([
  { padding: 0, mode: undefined },
  { padding: 20_000, mode: "with-core" },
  { padding: 26_000, mode: "link-only" },
])("rotation keeps the order immediately after a stale role table with $padding bytes of padding", async ({ padding, mode }) => {
  const project = "proj-a";
  await seatIncumbent("seed", "req_adjacent_seed");
  const order = "- Hold the release until the checks finish.";
  const stale = orchestratorRoleTable([]);
  const current = orchestratorRoleTable(loadRoleDefinitionsOrDefaults(project));
  const mandate = "c".repeat(padding) + "Own the board.\n\n" + stale + "\n" + order;
  const { deps, recorded } = dependencies({
    spawn: async body => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(88) } };
    },
  });
  const result = await executeOrchestratorRotation({ project, clientRequestId: "req_adjacent", mandate }, deps);
  expect(result.status).toBe(200);
  expect(orchestratorSeatFor(project).active?.linkedRotation).toBe(mode);
  const prompt = String(recorded.spawns[0]!.prompt);
  const files = await readHandoffFiles(project, prompt);
  expect(files).toHaveLength(mode ? 1 : 0);
  if (mode !== "link-only") expect(prompt).toContain(order);
  const complete = files[0] ?? prompt;
  expect(complete).toContain(order);
  expect(complete).toContain(current);
  const delivery = [prompt, ...files].join("\n");
  expect(delivery).not.toContain(stale);
  expect(delivery.split(ORCHESTRATOR_ROLE_TABLE_HEADING)).toHaveLength(2);
});

test("link-only rotation preserves an inline role-table quotation through paged reads", async () => {
  const project = "proj-a";
  await seatIncumbent("seed", "req_quotation_seed");
  const order = `When you see "${ORCHESTRATOR_ROLE_TABLE_HEADING}", check prior order before proceeding.\n\n`;
  const core = order + "c".repeat(MAX_STRUCTURED_TEXT_BYTES - launchOverheadBytes("spawn", undefined, project) - Buffer.byteLength(order));
  const { deps, recorded } = dependencies({
    spawn: async body => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(87) } };
    },
  });
  const result = await executeOrchestratorRotation({ project, clientRequestId: "req_quotation", mandate: core }, deps);
  expect(result.status).toBe(200);
  expect(orchestratorSeatFor(project).active?.linkedRotation).toBe("link-only");
  const file = /^full text: (.+)$/m.exec(String(recorded.spawns[0]!.prompt))![1]!;
  const full = await readLinkedText(project, file);
  expect(full).toStartWith(core);
  expect(full).toContain(orchestratorRoleTable(loadRoleDefinitionsOrDefaults(project)));
});

const fallbackBytes = Buffer.byteLength(roleSpawnPrompt({ role: "orchestrator", scaffold: "" }, "x")) - 1;
// Besides the link, the core travels with the pending designation (#5490).
for (const room of [0, fallbackBytes + 1_400]) {
  test(`linked rotation keeps the full core with ${room} bytes left for delivery`, async () => {
    const project = "proj-a";
    await seatIncumbent("own the board", "req_core_seed");
    const core = "c".repeat(MAX_STRUCTURED_TEXT_BYTES - room);
    const notes = "🧭".repeat(4_000) + " end";
    const request = { project, clientRequestId: "req_core_rotation", mandate: core, handoffNotes: notes };
    const prompts: string[] = [];
    const { deps } = dependencies({
      spawn: async body => {
        prompts.push(String(body.prompt));
        if (prompts.length === 1) return { status: 409, body: { code: "AUTO_UPDATE_DRAIN" } };
        return { status: 200, body: { ok: true, conversationId: successorId(82) } };
      },
    });
    expect((await executeOrchestratorRotation(request, deps)).body.code).toBe("launch_held_for_update");
    const pending = orchestratorSeatFor(project).pending!;
    expect(pending.mandate).toStartWith(core);
    expect(pending.linkedRotation).toBe(room ? "with-core" : "link-only");
    expect(prompts[0]).toContain('"designation":"req_core_rotation"');
    const file = /^full text: (.+)$/m.exec(prompts[0]!)![1]!;
    const full = await readLinkedText(project, file);
    expect(full).toStartWith(core);
    expect(full).toContain(orchestratorRoleTable(loadRoleDefinitionsOrDefaults(project)));
    expect(full).toContain(notes);
    expect(full).toContain(HANDOFF_BOARD_REPORT_POINTER);
    const role = resolveSpawnRole({ role: "orchestrator", roleParams: { mode: "standard" }, project });
    if (!role.ok || !role.value) throw new Error("missing spawn role");
    expect(Buffer.byteLength(roleSpawnPrompt(role.value, prompts[0]!))).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES - 128);
    expect((await executeOrchestratorRotation(request, deps)).status).toBe(200);
    expect(prompts).toEqual([prompts[0]!, prompts[0]!]);
  });
}

test("rotation links notes that fit the inline cap but exceed the remaining launch space", async () => {
  await seatIncumbent("own the board", "req_00001035");

  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(8), path: "/tmp/successor.jsonl" } };
    },
    summarizeHandoffs: async () => ({ kind: "digest", text: "d".repeat(4_000) }),
  });

  const trimmed = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00001036",
    /* A core sized to leave room for the handoff after the ladder runs, derived
       rather than hand-tuned: whatever delivery appends around a mandate — the
       initial-status contract, the clock handover (#1245), the task-ownership
       section (#1720) — comes off the core, so a directive that grows moves
       this fixture instead of leaving a stale byte count in a comment. The
       reserve left over is enough for a TRIMMED handoff and not enough for the
       history, which is the band this case has to land in; the assertions
       below fail loudly in either direction if it does not. */
    // Include the history pointer, the pending designation and the reserve in the preview band.
    mandate: stackedMandate("c".repeat(trimBandCoreBytes(2_250)), 2),
    handoffNotes: "n".repeat(2_000),
  }, deps);

  expect(trimmed.status).toBe(200);
  const prompt = String(recorded.spawns[0]!.prompt);
  expect(prompt).not.toContain(HISTORY_HEADING);
  expect(prompt).toContain("nnnn…\nfull text: ");
  expect(fs.readFileSync(/^full text: (.+)$/m.exec(prompt)![1]!, "utf8")).toBe("n".repeat(2_000));
  expect(launchBytes(prompt)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES);
  const historyFile = handoffTextPath("proj-a", "d".repeat(4_000));
  expect(prompt).toContain(historyFile);
  expect(fs.readFileSync(historyFile, "utf8")).toBe("d".repeat(4_000));
  expect(trimmed.body.handoff).toMatchObject({ history: "digest", historyDropped: true });
  expect(Number((trimmed.body.handoff as Record<string, unknown>).notesTruncatedTo)).toBeLessThan(2_000);

  // The core alone exceeds the hard limit by one byte.
  const seatedBefore = orchestratorSeatFor("proj-a").active?.conversationId;
  const refused = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00001037",
    mandate: "c".repeat(MAX_STRUCTURED_TEXT_BYTES + 1),
  }, deps);

  expect(refused.status).toBe(413);
  expect(refused.body).toMatchObject({ code: "mandate_too_large", bound: MAX_STRUCTURED_TEXT_BYTES, excess: 1 });
  expect(refused.body.error).toContain("core mandate");
  expect(refused.body.rotatedFrom).toMatchObject({ conversationId: seatedBefore });
  expect(recorded.spawns).toHaveLength(1);
  const { active, pending } = orchestratorSeatFor("proj-a");
  expect(pending).toBeNull();
  expect(active?.conversationId).toBe(seatedBefore);
});

/* One byte past the envelope, the first part that is longer than its link moves
   to a file. What the successor may do before it commits stays (#5490). */
test.each([["a whole note", "n".repeat(900)], ["no note", undefined]] as const)("a rotation one byte short of its full handoff with %s links a part and keeps the pending designation inline", async (_name, handoffNotes) => {
  await seatIncumbent("own the board", "req_header_seed");
  const { deps, recorded } = dependencies({
    spawn: async body => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(300 + recorded.spawns.length), path: "/tmp/successor.jsonl" } };
    },
  });
  // Every id here has one length, so only the core moves the size.
  const rotate = (clientRequestId: string, core: number) =>
    executeOrchestratorRotation({ project: "proj-a", clientRequestId, mandate: "c".repeat(core), ...(handoffNotes ? { handoffNotes } : {}) }, deps);
  expect((await rotate("req_header_one", 1_000)).status).toBe(200);
  const room = MAX_STRUCTURED_TEXT_BYTES - launchBytes(String(recorded.spawns[0]!.prompt));
  expect((await rotate("req_header_two", 1_000 + room)).status).toBe(200);
  expect(launchBytes(String(recorded.spawns[1]!.prompt))).toBe(MAX_STRUCTURED_TEXT_BYTES);

  const short = await rotate("req_header_six", 1_001 + room);
  expect(short.status).toBe(200);
  const prompt = String(recorded.spawns[2]!.prompt);
  expect(launchBytes(prompt)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES - 128);
  const files = await readHandoffFiles("proj-a", prompt);
  expect(files).toHaveLength(1);
  if (handoffNotes) expect(files).toEqual([handoffNotes]);
  else expect(files[0]).toContain("You are replacing orchestrator conversation");
  expect(prompt).toContain('"designation":"req_header_six"');
});

test("AC5: a designation whose delivery fails is terminal and the next rotation clears it", async () => {
  await seatIncumbent("own the board", "req_00001040");

  const envelopeError = "structured message text exceeds the 32000-byte envelope bound";
  const failing = dependencies({
    spawn: async () => ({ status: 413, body: { error: envelopeError } }),
  });
  const failed = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001041" }, failing.deps);

  expect(failed.status).toBe(413);
  expect(orchestratorSeatFor("proj-a").history.at(-1)?.seat.intent.error).toBe(envelopeError);
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(NEW_ID);

  const successor = successorId(9);
  const healthy = dependencies({
    spawn: async () => ({ status: 200, body: { ok: true, conversationId: successor, path: "/tmp/successor.jsonl" } }),
  });
  const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001042" }, healthy.deps);

  expect(rotated.status).toBe(200);
  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active?.conversationId).toBe(successor);
  /* No dead banner survives: the failed intent is terminalized into history. */
  expect(pending).toBeNull();
  expect(history[0]).toMatchObject({
    reason: "terminal_error",
    seat: { intent: { clientRequestId: "req_00001041", error: envelopeError } },
  });
});

test("AC5: an existing-mode designation whose delivery fails is cleared by the next create", async () => {
  await seatIncumbent("own the board", "req_00001045");

  const failing = dependencies({ deliver: async () => ({ ok: false, error: "host is dead" }) });
  const failed = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "adopt me",
    clientRequestId: "req_00001046",
    conversationId: OLD_ID,
  }, failing.deps);

  expect(failed.status).toBe(502);
  expect(orchestratorSeatFor("proj-a").history.at(-1)?.seat.intent.error).toBe("host is dead");

  const { deps } = dependencies();
  const created = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "adopt me properly",
    clientRequestId: "req_00001047",
    conversationId: OLD_ID,
  }, deps);

  expect(created.status).toBe(200);
  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active?.conversationId).toBe(OLD_ID);
  expect(pending).toBeNull();
  expect(history[0]).toMatchObject({ reason: "terminal_error", seat: { intent: { clientRequestId: "req_00001046" } } });
});

/* A 5xx or a lost response classifies AMBIGUOUS client-side, so the draft KEEPS
   its key and retries with it (`classifySeatFailure` in seatState.ts). That
   retry used to hit the errored intent's same-key replay, which re-sent the
   STORED mandate — the very text that had just failed — and left the failed row
   in the blocking pending position: the permanent banner from the incident. */

test("AC5: retrying a failed rotation with its OWN key delivers the recomposed mandate, not the one that failed", async () => {
  await seatIncumbent(stackedMandate("own the board", 3), "req_00001060");

  const envelopeError = "structured message text exceeds the 32000-byte envelope bound";
  const failing = dependencies({
    spawn: async (body) => {
      failing.recorded.spawns.push(body);
      return { status: 502, body: { error: envelopeError } };
    },
  });
  const failed = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00001061",
    mandate: stackedMandate("own the board", 3),
    handoffNotes: "first attempt",
  }, failing.deps);

  expect(failed.status).toBe(502);
  expect(orchestratorSeatFor("proj-a").history.at(-1)?.seat.intent.error).toBe(envelopeError);

  const successor = successorId(11);
  const retry = dependencies({
    spawn: async (body) => {
      retry.recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successor, path: "/tmp/successor.jsonl" } };
    },
  });
  const rotated = await executeOrchestratorRotation({
    project: "proj-a",
    clientRequestId: "req_00001061",
    mandate: stackedMandate("own the board", 3),
    handoffNotes: "second attempt",
  }, retry.deps);

  expect(rotated.status).toBe(200);
  /* Recomposed, not replayed: the spawned prompt carries THIS attempt's notes,
     one history section and one handoff — the stored mandate is gone. */
  expect(retry.recorded.spawns).toHaveLength(1);
  const prompt = String(retry.recorded.spawns[0]!.prompt);
  expect(prompt).toContain("second attempt");
  expect(prompt).not.toContain("first attempt");
  expect(prompt.split(HANDOFF_HEADING)).toHaveLength(2);
  expect(prompt.split(HISTORY_HEADING)).toHaveLength(2);

  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active?.conversationId).toBe(successor);
  expect(pending).toBeNull();
  expect(history).toMatchObject([{ reason: "terminal_error", seat: { intent: { clientRequestId: "req_00001061", error: envelopeError } } }]);
});

test("AC5: retrying a failed existing-mode designation with its OWN key clears it and delivers the edited mandate", async () => {
  await seatIncumbent("own the board", "req_00001065");

  const failing = dependencies({ deliver: async () => ({ ok: false, error: "host is dead" }) });
  const failed = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "adopt me",
    clientRequestId: "req_00001066",
    conversationId: OLD_ID,
  }, failing.deps);

  expect(failed.status).toBe(502);
  expect(orchestratorSeatFor("proj-a").history.at(-1)?.seat.intent.error).toBe("host is dead");

  const { deps, recorded } = dependencies();
  const retried = await executeOrchestratorSeatRequest({
    project: "proj-a",
    mandate: "adopt me, corrected",
    clientRequestId: "req_00001066",
    conversationId: OLD_ID,
  }, deps);

  expect(retried.status).toBe(200);
  expect(recorded.deliveries).toHaveLength(1);
  expect(recorded.deliveries[0]!.text).toContain("adopt me, corrected");
  /* Exactly-once survives the fresh intent: the message id is derived from the
     key, so a first delivery that actually landed is still deduplicated. */
  expect(recorded.deliveries[0]!.clientMessageId).toBe("orchmandate_req_00001066");

  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active?.conversationId).toBe(OLD_ID);
  expect(active?.mandate).toContain("adopt me, corrected");
  expect(pending).toBeNull();
  expect(history).toMatchObject([{ reason: "terminal_error", seat: { intent: { clientRequestId: "req_00001066" } } }]);
});

/* The seat record shares state.sqlite with every other store. A designation
   that meets another writer's open transaction is answered busy and retried
   inside the request; it seats once and delivers once. */
test("an adoption whose seat write meets another state writer's transaction is retried and seats once", async () => {
  await seatIncumbent("own the board", "req_00001070");
  const blocker = new Database(path.join(sandbox, "state.sqlite"));
  blocker.exec("BEGIN IMMEDIATE");
  const released = new Promise<void>((resolve) => setTimeout(() => { blocker.exec("ROLLBACK"); resolve(); }, 40));
  try {
    const { deps, recorded } = dependencies();
    const result = await executeOrchestratorSeatRequest({
      project: "proj-a",
      mandate: "adopt me",
      clientRequestId: "req_00001071",
      conversationId: OLD_ID,
    }, deps);
    expect(result.status).toBe(200);
    expect(recorded.deliveries).toHaveLength(1);
    expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: { conversationId: OLD_ID }, pending: null, history: [] });
  } finally {
    await released;
    blocker.close();
  }
});

/** Twelve rotations, each with the maximum handoff payload the caps allow. */
async function rotateTwelveTimes(
  project: string,
  summarizeHandoffs: SeatCommandDependencies["summarizeHandoffs"],
): Promise<{ prompts: string[]; historyDropped: boolean[] }> {
  const seeded = dependencies({
    conversationTarget: (conversationId) => ({ kind: "eligible", conversationId, path: "/tmp/incumbent.jsonl", cwd: "/workspace", project, engine: "claude" }),
  });
  const created = await executeOrchestratorSeatRequest({
    ...spawnRequest(`req_${project}_seed_0001`),
    project,
    mandate: ORCHESTRATOR_SYSTEM_PROMPT,
  }, seeded.deps);
  expect(created.status).toBe(200);

  const prompts: string[] = [];
  const historyDropped: boolean[] = [];
  for (let rotation = 1; rotation <= 12; rotation += 1) {
    const { deps } = dependencies({
      conversationTarget: (conversationId) => ({ kind: "eligible", conversationId, path: "/tmp/incumbent.jsonl", cwd: "/workspace", project, engine: "claude" }),
      spawn: async (body) => {
        prompts.push(String(body.prompt));
        return { status: 200, body: { ok: true, conversationId: successorId(100 + rotation), path: "/tmp/successor.jsonl" } };
      },
      summarizeHandoffs,
    });
    const rotated = await executeOrchestratorRotation({
      project,
      clientRequestId: `req_${project}_rot_${String(rotation).padStart(4, "0")}`,
      handoffNotes: "n".repeat(2_000),
    }, deps);
    expect(rotated.status).toBe(200);
    historyDropped.push((rotated.body.handoff as { historyDropped?: boolean } | undefined)?.historyDropped === true);
  }
  return { prompts, historyDropped };
}

test("AC6: twelve rotations keep every successor mandate inside the structured envelope", async () => {
  const summarized = await rotateTwelveTimes("proj-a", async () => ({ kind: "digest", text: "d".repeat(3_800) }));
  const fellBack = await rotateTwelveTimes("proj-b", async () => ({ kind: "fallback", reason: "exhausted" }));

  expect(summarized.prompts).toHaveLength(12);
  expect(fellBack.prompts).toHaveLength(12);
  for (const prompt of [...summarized.prompts, ...fellBack.prompts]) {
    expect(launchBytes(prompt)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES);
    expect(prompt.split(HANDOFF_HEADING)).toHaveLength(2);
  }
  /* A section is present once when it fits; an envelope trim reports that it
     dropped the history instead of silently losing it. */
  for (const result of [summarized, fellBack]) {
    for (let index = 1; index < result.prompts.length; index += 1) {
      expect(result.prompts[index]!.split(HISTORY_HEADING)).toHaveLength(result.historyDropped[index] ? 1 : 2);
    }
  }
});

test("a rotation whose summarizer is slow cannot revoke the designation that settled while it waited", async () => {
  await seatIncumbent(stackedMandate("own the board", 2), "req_00001200");
  const superseded = orchestratorSeatFor("proj-a").active!;

  let enterSummarizer = (): void => {};
  const entered = new Promise<void>((resolve) => { enterSummarizer = resolve; });
  let releaseSummarizer = (): void => {};
  const released = new Promise<void>((resolve) => { releaseSummarizer = resolve; });

  const stale = dependencies({
    spawn: async (body) => {
      stale.recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(20), path: "/tmp/stale-successor.jsonl" } };
    },
    summarizeHandoffs: async (request) => {
      stale.recorded.digests.push(request);
      enterSummarizer();
      await released;
      return { kind: "digest", text: "Decisions:\n- composed against the superseded incumbent" };
    },
  });
  const rotating = executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001201" }, stale.deps);
  await entered;

  /* A newer designation settles WHILE the rotation is parked in its summarizer,
     so the rotation's incumbent, its mandate and its handoff are all stale. */
  const newer = dependencies({
    spawn: async () => ({ status: 200, body: { ok: true, conversationId: successorId(21), path: "/tmp/newer.jsonl" } }),
  });
  const seated = await executeOrchestratorSeatRequest({
    ...spawnRequest("req_00001202"),
    mandate: "own the board, freshly designated",
    replaceIncumbent: true,
  }, newer.deps);
  expect(seated.status).toBe(200);

  releaseSummarizer();
  const rotated = await rotating;

  /* Refused with the conflict, not silently applied on top of the newer seat. */
  expect(rotated.status).toBe(409);
  expect(rotated.body).toMatchObject({
    code: "incumbent_changed",
    currentConversationId: successorId(21),
    rotatedFrom: { conversationId: superseded.conversationId, seatEpoch: superseded.seatEpoch },
  });
  /* No successor was spawned for it and no intent is left pending. */
  expect(stale.recorded.spawns).toEqual([]);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
  /* The newer orchestrator still holds the seat, unrevoked. */
  const active = orchestratorSeatFor("proj-a").active!;
  expect(active.conversationId).toBe(successorId(21));
  expect(active.seatEpoch).toBeGreaterThan(superseded.seatEpoch);
  expect(activeOrchestratorSeats().map((seat) => seat.conversationId)).toEqual([successorId(21)]);
  expect(orchestratorRevocations().some((revocation) => revocation.conversationId === successorId(21))).toBeFalse();
  /* Rotating again recomposes from the seated orchestrator and succeeds. */
  const retried = dependencies({
    spawn: async (body) => {
      retried.recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(22), path: "/tmp/retried.jsonl" } };
    },
  });
  const second = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001203" }, retried.deps);
  expect(second.status).toBe(200);
  expect(orchestratorSeatFor("proj-a").active?.promptVersion).toBe(ORCHESTRATOR_PROMPT_VERSION);
  expect(orchestratorSeatFor("proj-a").active!.conversationId).toBe(successorId(22));
});

/** A second designation already in flight beside the seated incumbent: its
    launch was accepted, but the request that accepted it never activated the
    intent, so only reconciliation can seat it. */
function seedPendingBesideIncumbent(input: { clientRequestId: string; launchId: string }): void {
  const state = readOrchestratorSeatFile() as unknown as { nextSeatEpoch: number; pending: Record<string, unknown> };
  state.pending["proj-a"] = {
    project: "proj-a",
    seatEpoch: state.nextSeatEpoch,
    conversationId: null,
    path: null,
    engine: "claude",
    model: "opus",
    runtimeIdentityFrozen: true,
    mandate: "own the board, freshly designated",
    promptVersion: null,
    predecessorConversationId: null,
    state: "pending",
    intent: { clientRequestId: input.clientRequestId, mode: "spawn", launchId: input.launchId, error: null },
    designatedAt: AT,
    activatedAt: null,
  };
  state.nextSeatEpoch += 1;
  writeStoredSeatRecord(state);
}

test("a pending launch that settles DURING summarization is seated, and the stale rotation cannot replace it", async () => {
  await seatIncumbent(stackedMandate("own the board", 2), "req_00001210");
  const superseded = orchestratorSeatFor("proj-a").active!;
  const newer = successorId(30);
  seedPendingBesideIncumbent({ clientRequestId: "req_00001211", launchId: "launch_newer" });

  /* The settlement flips exactly once, inside the summarizer: UNKNOWN when the
     rotation reconciles and reads its incumbent, SETTLED by the time it
     composes. No timers, no interleaved requests — just the durable receipt
     changing under a rotation that is parked on an await. */
  let summarized = false;
  const stale = dependencies({
    spawn: async (body) => {
      stale.recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: successorId(31), path: "/tmp/stale-successor.jsonl" } };
    },
    summarizeHandoffs: async (request) => {
      stale.recorded.digests.push(request);
      summarized = true;
      return { kind: "digest", text: "Decisions:\n- composed against the superseded incumbent" };
    },
    launchSettlement: () => (summarized
      ? { kind: "settled", conversationId: newer, path: "/tmp/newer.jsonl", launchId: "launch_newer" }
      : { kind: "unknown" }),
  });

  const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00001212" }, stale.deps);

  expect(rotated.status).toBe(409);
  expect(rotated.body).toMatchObject({
    code: "incumbent_changed",
    rotatedFrom: { conversationId: superseded.conversationId, seatEpoch: superseded.seatEpoch },
  });
  /* Nothing was spawned for the stale rotation and no intent is left pending. */
  expect(stale.recorded.spawns).toEqual([]);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
  /* The reconciled designation holds the seat, unrevoked. */
  const active = orchestratorSeatFor("proj-a").active!;
  expect(active.conversationId).toBe(newer);
  expect(active.seatEpoch).toBeGreaterThan(superseded.seatEpoch);
  expect(activeOrchestratorSeats().map((seat) => seat.conversationId)).toEqual([newer]);
  expect(orchestratorRevocations().some((revocation) => revocation.conversationId === newer)).toBeFalse();
});

for (const model of ["gpt-6-astra", "gpt-5.6-sol"]) {
  test(`${model} seat rotation inherits its engine and model`, async () => {
    const { deps, recorded } = dependencies();
    const created = await executeOrchestratorSeatRequest({ ...spawnRequest(), engine: "codex", model, effort: "medium" }, deps);
    expect(created.status).toBe(200);
    deps.spawn = async (body) => {
      recorded.spawns.push(body);
      return { status: 200, body: { ok: true, conversationId: OLD_ID, path: "/tmp/successor.jsonl" } };
    };
    const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_rotate_model" }, deps);
    expect(rotated.status).toBe(200);
    expect(recorded.spawns[1]).toMatchObject({ engine: "codex", model });
    expect(orchestratorSeatFor("proj-a").active).toMatchObject({ engine: "codex", model, conversationId: OLD_ID, predecessorConversationId: NEW_ID });
  });
  for (const effort of ["max", "ultra"]) {
    test(`${model} seat creation and explicit rotation accept ${effort}`, async () => {
      const { deps, recorded } = dependencies();
      const created = await executeOrchestratorSeatRequest({ ...spawnRequest(), engine: "codex", model, effort }, deps);
      expect(created.status).toBe(200);
      const rotated = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_rotate_effort", engine: "codex", model, effort }, deps);
      expect(rotated.status).toBe(200);
      expect(recorded.spawns[1]).toMatchObject({ engine: "codex", model, effort });
    });
  }
}

/* ------------------------------------------------------------------------ */
/* A short account write by another engine never fails a creation.           */
/* ------------------------------------------------------------------------ */

/** The account store's lock as ANOTHER writer holds it: the lock file the
    account controller's «Codex login commit» leaves while it writes, owned by
    a live process so nobody may reap it. Returns the release. */
function holdAccountStoreAs(holder: string): () => void {
  const lock = path.join(sandbox, "account-selection.lock");
  let namespace: string | null = null;
  try { namespace = fs.readlinkSync("/proc/self/ns/pid"); } catch { namespace = null; }
  fs.writeFileSync(lock, JSON.stringify({
    pid: process.pid,
    startIdentity: procBackend.processIdentity(process.pid),
    ns: namespace,
    token: "another-writer",
    holder,
    acquiredAt: Date.now(),
  }), { flag: "wx" });
  return () => fs.rmSync(lock, { force: true });
}

test("REGRESSION: a Codex login commit that takes the lock while the launch is being accepted does not fail the creation", async () => {
  const { deps } = dependencies({
    /* The incident's order: the launch is accepted, and the account controller
       takes the lock for a few milliseconds just as the seat is activated. */
    spawn: async () => {
      const release = holdAccountStoreAs("Codex login commit");
      setTimeout(release, 120);
      return { status: 202, body: { ok: true, conversationId: NEW_ID, path: null, launchId: "launch_busy_1" } };
    },
  });

  const result = await executeOrchestratorSeatRequest(spawnRequest("req_busy_0001"), deps);

  expect(result.status).toBe(202);
  expect(result.body).toMatchObject({ accepted: true, conversationId: NEW_ID });
  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active).toMatchObject({ conversationId: NEW_ID, state: "active", intent: { clientRequestId: "req_busy_0001", launchId: "launch_busy_1", error: null } });
  expect(pending).toBeNull();
  expect(history).toEqual([]);
});

test("REGRESSION: a lock held when the designation begins is waited out and the request replayed, with one launch", async () => {
  const release = holdAccountStoreAs("Codex login commit");
  setTimeout(release, 120);
  const { deps, recorded } = dependencies();

  const result = await executeOrchestratorSeatRequest(spawnRequest("req_busy_0002"), deps);

  expect(result.status).toBe(200);
  expect(recorded.spawns).toHaveLength(1);
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(NEW_ID);
});

test("a spawn route that answers its own busy store is replayed under the same attempt id", async () => {
  let calls = 0;
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      calls += 1;
      return calls === 1
        ? { status: 500, body: { error: "account mutation is busy; held by Codex login commit (pid 4242, age 2 ms); retry shortly" } }
        : { status: 200, body: { ok: true, state: "settled", conversationId: NEW_ID, path: "/tmp/new.jsonl", launchId: "launch_1" } };
    },
  });

  const result = await executeOrchestratorSeatRequest(spawnRequest("req_busy_0003"), deps);

  expect(result.status).toBe(200);
  expect(recorded.spawns.map((body) => body.clientAttemptId)).toEqual(["req_busy_0003", "req_busy_0003"]);
  expect(orchestratorSeatFor("proj-a").history).toEqual([]);
});

test("a newly activated seat publishes identity when request replay is disabled", async () => {
  const { deps, recorded } = dependencies({ seatStoreWaitMs: 0 });
  const result = await executeOrchestratorSeatRequest(spawnRequest("req_identity_no_replay"), deps);
  expect(result.status).toBe(200);
  expect(recorded.identityStamps).toHaveLength(1);
});

test("reconcileCompletedSeatReplay waits out a short foreign holder without needing a request replay", async () => {
  seedLegacyActiveSeat("req_completed_holder");
  const file = readOrchestratorSeatFile();
  file.seats["proj-a"]!.path = null;
  writeStoredSeatRecord(file);
  const holder = await foreignAccountHolder();
  let armed = false;
  const { deps, recorded } = dependencies({
    seatStoreWaitMs: 0,
    resolvedConversation: () => null,
    // Active-launch reconciliation calls this immediately before pending and
    // completed replay reconciliation. Preparation cannot consume the hold.
    launchSettlement: () => {
      if (!armed) {
        expect(fs.existsSync(path.join(sandbox, "account-selection.lock"))).toBe(true);
        holder.releaseAfter(18);
        armed = true;
      }
      return { kind: "unknown" };
    },
  });
  try {
    const result = await executeOrchestratorSeatRequest(spawnRequest("req_completed_holder"), deps);
    expect(armed).toBe(true);
    expect(result.status).toBe(200);
    expect(recorded.spawns).toEqual([]);
    expect(recorded.identityStamps).toHaveLength(1);
  } finally { await holder.close(); }
});

test("rotation waits out a 120 ms foreign holder while confirming a provisional incumbent", async () => {
  const { deps, recorded } = dependencies({ spawn: async () => ({ status: 202, body: { ok: true, conversationId: OLD_ID, path: null, launchId: "incumbent-launch" } }) });
  await executeOrchestratorSeatRequest(spawnRequest("req_rotation_incumbent"), deps);
  deps.spawn = async body => { recorded.spawns.push(body); return { status: 200, body: { ok: true, conversationId: NEW_ID, path: "/tmp/new.jsonl", launchId: "successor-launch" } }; };
  const holder = await foreignAccountHolder();
  let timerRan = false;
  const timer = setTimeout(() => { timerRan = true; }, 40);
  try {
    holder.releaseAfter(120);
    const result = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_rotation_holder" }, deps);
    expect(result.status).toBe(200);
    expect(timerRan).toBe(true);
    expect(recorded.spawns).toHaveLength(1);
    expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(NEW_ID);
    expect(orchestratorSeatFor("proj-a").history).toEqual([]);
  } finally { clearTimeout(timer); await holder.close(); }
});

test("rotation preserves an accepted successor when activation exhausts its store wait", async () => {
  const { deps } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest("req_rotation_predecessor"), deps);
  let holder: Awaited<ReturnType<typeof foreignAccountHolder>> | undefined;
  let launches = 0;
  Object.assign(deps, {
    seatStoreWaitMs: 80,
    resolvedConversation: () => null,
    spawn: async () => {
      launches += 1;
      holder = await foreignAccountHolder();
      holder.releaseAfter(10);
      return { status: 202, body: { ok: true, conversationId: OLD_ID, path: null, launchId: "accepted-successor" } };
    },
    launchSettlement: () => ({ kind: "settled", conversationId: OLD_ID, path: null, launchId: "accepted-successor" }),
    stampRegistryIdentity: () => { throw new AccountMutationBusyError(); },
  });
  try {
    const result = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_rotation_accepted" }, deps);
    expect(result.status).toBe(503);
    expect(launches).toBe(1);
    expect(orchestratorSeatFor("proj-a").active?.intent.clientRequestId).toBe("req_rotation_accepted");
    expect(orchestratorSeatFor("proj-a").history).toEqual([]);
    expect(String(result.body.error)).not.toMatch(/pid|Codex|held by|account mutation/i);
  } finally { await holder?.close(); }
});

for (const answer of [
  { code: "account_store_busy", error: "The account store is temporarily busy; try again shortly." },
  { code: "account_admission_changed", error: "The account changed while preparing the launch; try again shortly." },
  { error: "spawn account changed during admission" },
]) {
  test(`seat replays a pre-reservation refusal ${answer.code ?? "from an older admission"} under the same key`, async () => {
    const { deps, recorded } = dependencies({ spawn: async body => {
      recorded.spawns.push(body);
      return recorded.spawns.length === 1 ? { status: 503, body: answer }
        : { status: 202, body: { ok: true, conversationId: NEW_ID, path: null, launchId: "replayed-launch" } };
    } });
    const result = await executeOrchestratorSeatRequest(spawnRequest("req_admission_replay"), deps);
    expect(result.status).toBe(202);
    expect(recorded.spawns.map(body => body.clientAttemptId)).toEqual(["req_admission_replay", "req_admission_replay"]);
    expect(orchestratorSeatFor("proj-a").history).toEqual([]);
  });
}

test("a store that stays busy answers once, in plain words, and records no holder or pid", async () => {
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      throw new AccountMutationBusyError("account mutation is busy; held by Codex login commit (pid 4242, age 2 ms); retry shortly");
    },
  });

  const result = await executeOrchestratorSeatRequest(spawnRequest("req_busy_0004"), deps);

  expect(result.status).toBe(503);
  expect(result.body).toMatchObject({ code: "seat_store_busy", retryable: true, error: SEAT_STORE_BUSY_REASON });
  expect(String(result.body.error)).not.toMatch(/pid|Codex|held by/);
  /* The first run and its bounded replays, and no more. */
  expect(recorded.spawns).toHaveLength(4);
  const { pending, history } = orchestratorSeatFor("proj-a");
  expect(pending).toBeNull();
  expect(history.at(-1)?.seat.intent.error).toBe(SEAT_STORE_BUSY_REASON);
});

test("a store that stays busy AFTER the launch was accepted leaves the intent for the read to seat", async () => {
  let release = () => {};
  const { deps } = dependencies({
    seatStoreWaitMs: 150,
    spawn: async () => {
      release = holdAccountStoreAs("Codex login commit");
      return { status: 202, body: { ok: true, conversationId: NEW_ID, path: null, launchId: "launch_busy_5" } };
    },
    launchSettlement: () => ({ kind: "settled", conversationId: NEW_ID, path: null, launchId: "launch_busy_5" }),
    resolvedConversation: () => null,
  });

  const result = await executeOrchestratorSeatRequest(spawnRequest("req_busy_0005"), deps);
  release();

  expect(result.status).toBe(503);
  expect(result.body).toMatchObject({ code: "seat_store_busy", retryable: true, seat: null });
  /* An agent is starting under this intent: «failed» would be a lie, so it
     stays pending and nothing is written to history. */
  expect(orchestratorSeatFor("proj-a").pending?.intent).toMatchObject({ clientRequestId: "req_busy_0005", error: null });
  expect(orchestratorSeatFor("proj-a").history).toEqual([]);

  await reconcileOrchestratorSeatLaunch("proj-a", deps);

  expect(orchestratorSeatFor("proj-a").active).toMatchObject({ conversationId: NEW_ID, intent: { clientRequestId: "req_busy_0005" } });
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
});

/* ------------------------------------------------------------------------ */
/* The pane's read brings a designation up to date with its launch.          */
/* ------------------------------------------------------------------------ */

test("lost response, then the launch settles: the read seats the orchestrator with no further request", async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_lost_0001", launchId: null, engine: "claude", model: "opus" });
  const { deps, recorded } = dependencies({
    launchSettlement: () => ({ kind: "settled", conversationId: NEW_ID, path: null, launchId: "launch_lost_1" }),
    /* Not readable yet: the seat is provisional, and must stay seated. */
    resolvedConversation: () => null,
  });

  await reconcileOrchestratorSeatLaunch("proj-a", deps);

  const { active, pending } = orchestratorSeatFor("proj-a");
  expect(pending).toBeNull();
  expect(active).toMatchObject({ conversationId: NEW_ID, state: "active", intent: { clientRequestId: "req_lost_0001", launchId: "launch_lost_1" } });
  expect(recorded.spawns).toEqual([]);
});

test("a reserved headroom successor at 97% survives a lost response and busy incumbent without admitting another key", async () => {
  const previousCodexHome = process.env.LLV_CODEX_HOME;
  process.env.LLV_CODEX_HOME = path.join(sandbox, "legacy-codex");
  // The reserved account is a real catalog account, so activation reads its own capacity.
  const { createManagedCodexAccount } = await import("@/lib/accounts/codex");
  const reserved = createManagedCodexAccount("account-b", { id: "account-b" });
  fs.writeFileSync(path.join(reserved.home, "auth.json"), "{}", { mode: 0o600 });
  const file = path.join(sandbox, "quota-reservations.json");
  let registry = new AgentRegistry(file);
  const old = registry.ensureConversation("codex", path.join(sandbox, "incumbent.jsonl"), "account-a");
  beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: "quota-incumbent",
    mode: "existing", engine: "codex", now: AT });
  const activated = completeOrchestratorSeatIntent({ project: "proj-a", clientRequestId: "quota-incumbent",
    conversationId: old.id, path: old.generations[0]!.path, now: AT });
  if (activated.kind !== "activated") throw new Error("expected an incumbent seat");
  const automaticReplacement = { conversationId: old.id, seatEpoch: activated.seat.seatEpoch,
    recheckCapacity: true as const, capacityPolicy: "headroom" as const };
  const clientRequestId = "seat-autorotate-reserved-successor";
  beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId,
    mode: "spawn", engine: "codex", model: "gpt-5.6-sol", automaticReplacement, now: AT });
  try {
    const { receipt } = await registry.beginSpawnRequestAsync({ engine: "codex", cwd: sandbox,
      clientAttemptId: clientRequestId, transport: "structured", accountId: "account-b",
      explicitProject: "proj-a", role: "orchestrator", launchProfile: { title: "Quota successor", model: "gpt-5.6-sol" } });
    expect(receipt.membershipAdmitted).toBe(true);
    registry.recordQuotaObservations([{
      engine: "codex", accountId: "account-b", authenticated: true, observedAt: AT, authCheckedAt: AT,
      limits: { session: { usedPercent: 97, resetsAt: null }, weekly: null, plan: null, capturedAt: Date.parse(AT) / 1000 },
      provenance: { source: "live", reason: null, staleSince: null }, bootId: "fixture",
    }]);
    registry.close();
    registry = new AgentRegistry(file);
    setAgentRegistryForTests(registry);
    let busy = true;
    const { deps, recorded } = dependencies({
      launchSettlement: productionSeatCommandDependencies.launchSettlement,
      automaticReplacementHold: () => busy ? { status: 409, body: { code: "rotation_turn_unsettled" } } : null,
      resolvedConversation: () => null,
    });
    await reconcileOrchestratorSeatLaunch("proj-a", deps);
    expect(orchestratorSeatFor("proj-a")).toMatchObject({
      active: { conversationId: old.id }, pending: { intent: { clientRequestId } }, history: [],
    });
    const retry = await executeOrchestratorRotation({ project: "proj-a", cwd: sandbox, engine: "codex", model: "gpt-5.6-sol", accountId: "account-c",
      clientRequestId: "quota-competing-successor", expectedIncumbentSeatEpoch: automaticReplacement.seatEpoch }, deps);
    expect(retry).toMatchObject({ status: 409, body: { code: "seat_intent_in_progress" } });
    expect(recorded.spawns).toEqual([]);
    expect(registry.spawnReceiptForClientAttempt("quota-competing-successor")).toBeNull();
    busy = false;
    // Without a transcript the accepted replacement keeps waiting; once its
    // launch materializes, the same reservation seats.
    await reconcileOrchestratorSeatLaunch("proj-a", deps);
    expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: { conversationId: old.id }, pending: { intent: { clientRequestId } } });
    const successorPath = path.join(sandbox, "quota-reserved-successor.jsonl");
    fs.writeFileSync(successorPath, "");
    registry.settleSpawn(receipt.launchId, { key: { engine: "codex", sessionId: "quota-reserved-successor" }, artifactPath: successorPath,
      cwd: sandbox, accountId: "account-b", launchProfile: receipt.launchProfile, status: "idle", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null });
    await reconcileOrchestratorSeatLaunch("proj-a", deps);
    expect(orchestratorSeatFor("proj-a")).toMatchObject({
      active: { conversationId: receipt.conversationId, intent: { launchId: receipt.launchId } }, pending: null, history: [],
    });
    expect(registry.spawnReceiptForClientAttempt(clientRequestId)?.launchId).toBe(receipt.launchId);
    expect(recorded.spawns).toEqual([]);
  } finally {
    setAgentRegistryForTests(null); registry.close();
    if (previousCodexHome === undefined) delete process.env.LLV_CODEX_HOME; else process.env.LLV_CODEX_HOME = previousCodexHome;
  }
});

test("lost response, then the launch fails: the read records the failure and frees the project", async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_lost_0002", launchId: null });
  const { deps } = dependencies({
    launchSettlement: () => ({ kind: "failed", error: "launch exited before a transcript materialized" }),
    now: () => "2026-07-29T00:01:18.000Z",
  });

  await reconcileOrchestratorSeatLaunch("proj-a", deps);

  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active).toBeNull();
  expect(pending).toBeNull();
  expect(history.at(-1)).toMatchObject({
    reason: "terminal_error",
    seat: { intent: { clientRequestId: "req_lost_0002", error: "launch exited before a transcript materialized" } },
  });
});

test("a failed launch under an intent that only just began is left for the request that owns it", async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_lost_0004", launchId: null });
  const failed = { kind: "failed", error: "launch exited before a transcript materialized" } as const;

  /* Five seconds after the intent began: a retry may be between its begin and
     the spawn route's claim of this very launch. */
  await reconcileOrchestratorSeatLaunch("proj-a", dependencies({ launchSettlement: () => failed, now: () => "2026-07-29T00:00:05.000Z" }).deps);
  expect(orchestratorSeatFor("proj-a").pending?.intent).toMatchObject({ clientRequestId: "req_lost_0004", error: null });

  await reconcileOrchestratorSeatLaunch("proj-a", dependencies({ launchSettlement: () => failed, now: () => "2026-07-29T00:00:20.000Z" }).deps);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
  expect(orchestratorSeatFor("proj-a").history.at(-1)?.seat.intent.error).toBe("launch exited before a transcript materialized");
});

test("an unreserved pending spawn retires only after grace and frees a fresh rotation key", async () => {
  seedPendingLaunchIntent({ clientRequestId: "quota-pending-without-receipt", launchId: null });
  const retired: string[] = [];
  const { deps } = dependencies({
    launchSettlement: () => ({ kind: "unreserved" }),
    retireUnconsumedLaunch: async key => { retired.push(key); },
    now: () => "2026-07-29T00:00:05.000Z",
  });
  await reconcileOrchestratorSeatLaunch("proj-a", deps);
  expect(orchestratorSeatFor("proj-a").pending?.intent.clientRequestId).toBe("quota-pending-without-receipt");
  const aged = { ...deps, now: () => "2026-07-29T00:00:20.000Z" };
  await reconcileOrchestratorSeatLaunch("proj-a", aged);
  expect(orchestratorSeatFor("proj-a").pending).toBeNull();
  expect(retired).toEqual(["quota-pending-without-receipt"]);
  expect(orchestratorSeatFor("proj-a").history.at(-1)).toMatchObject({
    reason: "terminal_error", seat: { intent: { clientRequestId: "quota-pending-without-receipt", error: expect.stringContaining("never admitted"),
      launchRetired: "unadmitted" } },
  });
  expect(beginOrchestratorSeatIntent({ project: "proj-a", mandate: "replacement", clientRequestId: "quota-new-target",
    mode: "spawn", engine: "claude" }).kind).toBe("begun");
});

test("launch timeout after activation: the read rolls the stillborn seat back instead of leaving it seated", async () => {
  const { deps } = dependencies({
    spawn: async () => ({ status: 202, body: { ok: true, conversationId: NEW_ID, path: null, launchId: "launch_timeout_1" } }),
    resolvedConversation: () => null,
  });
  expect((await executeOrchestratorSeatRequest(spawnRequest("req_timeout_001"), deps)).status).toBe(202);
  expect(orchestratorSeatFor("proj-a").active?.conversationId).toBe(NEW_ID);

  await reconcileOrchestratorSeatLaunch("proj-a", {
    ...deps,
    launchSettlement: () => ({ kind: "failed", error: "structured spawn transport failed: runtime host request timed out" }),
  });

  const { active, pending, history } = orchestratorSeatFor("proj-a");
  expect(active).toBeNull();
  expect(pending).toBeNull();
  expect(history.at(-1)?.seat.intent.error).toContain("runtime host request timed out");
});

test("a launch that has not settled is left exactly where it is by the read", async () => {
  seedPendingLaunchIntent({ clientRequestId: "req_lost_0003", launchId: null });
  const { deps } = dependencies();

  await reconcileOrchestratorSeatLaunch("proj-a", deps);

  expect(orchestratorSeatFor("proj-a").pending?.intent).toMatchObject({ clientRequestId: "req_lost_0003", error: null });
});

test("an exhausted admission revision replay keeps its own safe cause", async () => {
  const { deps, recorded } = dependencies({ seatStoreWaitMs: 0, spawn: async body => {
    recorded.spawns.push(body);
    throw new AccountAdmissionChangedError();
  } });
  const result = await executeOrchestratorSeatRequest(spawnRequest("req_changed_exhausted"), deps);
  expect(result.status).toBe(503);
  expect(result.body).toMatchObject({ code: "account_admission_changed", retryable: true, error: new AccountAdmissionChangedError().message });
  expect(recorded.spawns).toHaveLength(1);
});


for (const lastAuthor of ["member", "owner"] as const) test(`automatic rotation retains message authority until the owner speaks: ${lastAuthor}`, async () => {
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { createWorkspace } = await import("@/lib/team/workspaces");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  resetTeamStoreForTests();
  const registry = new AgentRegistry(path.join(sandbox, "workspace-rotation-registry.json"));
  setAgentRegistryForTests(registry);
  try {
    const store = teamStore();
    const owner = { id: "m_owner", name: "Owner", role: "owner" as const, status: "active" as const, color: "teal" as const,
      telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
    store.insertMember(owner); store.insertMember({ ...owner, id: "m_member", name: "Member", role: "member" });
    const workspaceId = `w_${"f".repeat(32)}`;
    createWorkspace(store, owner, { id: workspaceId, name: "Workspace", projects: ["proj-a"] });
    store.putWorkspaceMember(workspaceId, "m_member", "member", owner.id, AT);
    const conversation = registry.ensureForkedConversation("claude", path.join(sandbox, "seat.jsonl"), null,
      emptyLaunchProfile({ cwd: sandbox, project: "proj-a" }));
    const { deps } = dependencies();
    let admittedWorkspace: unknown;
    const spawn = deps.spawn;
    deps.spawn = (body, automatic, admission) => {
      admittedWorkspace = admission?.workspace;
      return spawn(body, automatic, admission);
    };
    expect((await executeOrchestratorSeatRequest({ ...spawnRequest("workspace-old-seat"), conversationId: conversation.id }, deps)).status).toBe(200);
    store.admitConversationMember(conversation.id, "m_member");
    if (lastAuthor === "owner") store.admitConversationMember(conversation.id, owner.id);
    expect((await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "workspace-seat-rotation" }, deps)).status).toBe(200);
    const expected = lastAuthor === "owner" ? undefined : { memberId: "m_member", workspaceId };
    // The launch is told the fence came from a message; the seat record says so in its own field.
    expect(admittedWorkspace).toEqual(expected && { ...expected, fromMessage: true });
    expect(orchestratorSeatFor("proj-a").active?.workspace).toEqual(expected);
    expect(orchestratorSeatFor("proj-a").active?.workspaceFromMessage).toBe(expected ? true : undefined);
  } finally { registry.close(); resetTeamStoreForTests(); }
});

test("tier roundtrip: create and rotate forward an explicit tier", async () => {
  const { deps, recorded } = dependencies();
  await executeOrchestratorSeatRequest({ ...spawnRequest(), engine: "codex", model: "gpt-6.1-sol", serviceTier: "ultrafast" }, deps);
  expect(recorded.spawns[0]).toMatchObject({ serviceTier: "ultrafast" });
  const result = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "tier-rotation", serviceTier: "priority" }, deps);
  expect(result.status).toBe(200);
  expect(recorded.spawns[1]).toMatchObject({ serviceTier: "priority" });
  expect(recorded.spawns[1]).not.toHaveProperty("inheritedServiceTier");
});

for (const offline of [false, true]) test.each([
  { selected: "ultrafast", applied: "ultrafast", fast: true },
  { selected: "priority", applied: "priority", fast: true },
  { selected: "standard", applied: "default", fast: false },
  { selected: "default", applied: "default", fast: false },
])(`selected $selected survives resume and rotation (offline=${offline})`, async ({ selected, applied, fast }) => {
  const filename = path.join(sandbox, "registry.json");
  let registry = new AgentRegistry(filename);
  const transcript = path.join(sandbox, "incumbent.jsonl");
  const conversation = registry.ensureConversation("codex", transcript, "account-a");
  registry.updateConversationLaunchProfile(conversation.id, { model: "gpt-6.1-sol", effort: "high", fast: true, serviceTier: "priority" });
  fs.writeFileSync(path.join(sandbox, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-6.1-sol", service_tiers: [{ id: "ultrafast" }, { id: "priority" }] },
  ] }));
  const calls: RuntimeTierRequest[] = [];
  const host = { setTier: async (request: RuntimeTierRequest) => {
    request.authorizeDispatch?.();
    calls.push(request);
    return { appliedTier: request.serviceTier, echoed: true, cut: "none" as const };
  } } as unknown as EngineHost;
  const { deps, recorded } = dependencies({ spawn: async body => {
    recorded.spawns.push(body);
    return { status: 200, body: { ok: true, conversationId: recorded.spawns.length === 1 ? conversation.id : NEW_ID, path: null } };
  } });
  try {
    expect((await executeOrchestratorSeatRequest({ ...spawnRequest(), engine: "codex", model: "gpt-6.1-sol" }, deps)).status).toBe(200);
    const selection = await changeConversationSpeed(conversation.id, selected, "selected-speed", {
      registry, host: async () => offline ? null : host,
      accounts: () => [{ id: "account-a", label: "Account A", home: sandbox, kind: "managed", sessionsDir: sandbox,
        authPresent: true, loginPane: null, createdAt: 0 }],
    });
    expect(selection).toMatchObject({ status: 200, body: { appliedTier: applied, echoed: !offline } });
    expect(calls.map(call => [call.serviceTier, call.cut])).toEqual(offline ? [] : [[applied, "none"]]);
    registry.close();
    registry = new AgentRegistry(filename);
    const generation = registry.conversation(conversation.id)!.generations.at(-1)!;
    const resumed = await registry.beginSpawnRequestAsync({
      engine: "codex", cwd: sandbox, accountId: "account-a", conversationId: conversation.id,
      purpose: "resume-successor", transport: "structured", expectedArtifactPath: transcript,
      launchProfile: { ...generation.launchProfile, title: "Resume selected speed" },
    });
    // The host replaces its input with this receipt before forwarding the tier.
    expect(resumed.receipt.launchProfile).toMatchObject({ serviceTier: applied, fast });
    expect(registry.settleSpawn(resumed.receipt.launchId, {
      key: { engine: "codex", sessionId: generation.id }, artifactPath: transcript, cwd: sandbox,
      accountId: "account-a", status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
    }).kind).toBe("settled");
    registry.close();
    registry = new AgentRegistry(filename);
    expect(registry.conversation(conversation.id)!.generations.at(-1)!.launchProfile).toMatchObject({ serviceTier: applied, fast });
    setAgentRegistryForTests(registry);
    expect((await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "selected-speed-rotation" }, deps)).status).toBe(200);
    expect(recorded.spawns[1]).toMatchObject({ inheritedServiceTier: applied });
    expect(recorded.spawns[1]).not.toHaveProperty("serviceTier");
    expect(recorded.spawns[1]).not.toHaveProperty("fast");
  } finally { registry.close(); }
});

test.each([false, true])("tier roundtrip: rotation inherits the explicit profile, excluding Turbo (turbo=%s)", async turbo => {
  const { writeSeatTickSettings, defaultSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  const registry = new AgentRegistry(path.join(sandbox, "registry.json"));
  setAgentRegistryForTests(registry);
  const conversation = registry.ensureConversation("codex", path.join(sandbox, "incumbent.jsonl"), "account-a");
  registry.updateConversationLaunchProfile(conversation.id, { model: "gpt-6.1-sol", effort: "high", fast: false, serviceTier: "ultrafast" });
  const { deps, recorded } = dependencies({ spawn: async body => {
    recorded.spawns.push(body);
    return { status: 200, body: { ok: true, conversationId: recorded.spawns.length === 1 ? conversation.id : NEW_ID, path: null } };
  } });
  try {
    await executeOrchestratorSeatRequest({ ...spawnRequest(), engine: "codex", model: "gpt-6.1-sol" }, deps);
    if (turbo) writeSeatTickSettings("proj-a", { ...defaultSeatTickSettings("proj-a"), turbo: {
      enabled: true, startedAt: AT, until: null, endedAt: null, endReason: null, updatedAt: AT,
      setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null }, why: null, plan: [],
      credits: { approved: false, accounts: [], approvedAt: null, withdrawnAt: null, withdrawnBy: null, withdrawnWhy: null },
      switches: [{ conversationId: conversation.id, accountId: "account-a", model: "gpt-6.1-sol", from: "priority", to: "ultrafast", state: "switched", at: AT }],
    } });
    const result = await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "tier-inherited" }, deps);
    expect(result.status).toBe(200);
    expect(recorded.spawns[1]).toMatchObject({ inheritedServiceTier: turbo ? "priority" : "ultrafast" });
    expect(recorded.spawns[1]).not.toHaveProperty("serviceTier");
    expect(recorded.spawns[1]).not.toHaveProperty("fast");
  } finally { registry.close(); }
});

/* The first orchestrator an installation ever has reads the project and offers one form. The instruction rides on that
   spawn's text only: it is decided under the seat store's lock, never stored in the mandate, and never repeated. */
const FIRST_ID = "conversation_66666666-6666-4666-8666-666666666666";
const firstRunSeat = (project = "proj-a") => orchestratorSeatFor(project).active;
const promptOf = (recorded: Recorded, index = 0) => String(recorded.spawns[index]!.prompt);

test("the first person-made designation on an empty installation ends its spawn text with the first-run instruction and records it", async () => {
  const { deps, recorded } = dependencies();
  expect((await executeOrchestratorSeatRequest(spawnRequest(), deps)).status).toBe(200);
  const prompt = promptOf(recorded);
  expect(prompt.endsWith(`\n\n${ORCHESTRATOR_FIRST_RUN_DIRECTIVE}`)).toBe(true);
  expect(prompt.split(ORCHESTRATOR_FIRST_RUN_DIRECTIVE)).toHaveLength(2);
  expect(firstRunSeat()?.firstRun).toBe(true);
  /* Never part of the stored mandate: what a rotation or a kept mandate rebuilds from. */
  expect(firstRunSeat()?.mandate).not.toContain(ORCHESTRATOR_FIRST_RUN_DIRECTIVE);
});

test("the first-run instruction fits the delivery bound beside the default mandate with headroom", () => {
  const delivered = orchestratorMandateForDelivery(ORCHESTRATOR_SYSTEM_PROMPT, []);
  expect(Buffer.byteLength(`${delivered}\n\n${ORCHESTRATOR_FIRST_RUN_DIRECTIVE}`) + launchOverheadBytes("spawn", { mode: "standard" })).toBeLessThan(MAX_STRUCTURED_TEXT_BYTES - 500);
});

test("a second designation in another project never gets the instruction, even while the first is still live", async () => {
  const { deps, recorded } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);
  await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000002"), project: "proj-b" }, deps);
  expect(promptOf(recorded, 0)).toContain(ORCHESTRATOR_FIRST_RUN_DIRECTIVE);
  expect(promptOf(recorded, 1)).not.toContain(ORCHESTRATOR_FIRST_RUN_DIRECTIVE);
  expect(firstRunSeat("proj-b")?.firstRun).toBeUndefined();
});

test("two first designations racing in different projects: only the one that began first carries the instruction", async () => {
  /* Both intents begin before either spawn answers; the store decides under its lock. */
  const releases: Array<() => void> = [];
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      await new Promise<void>((resolve) => releases.push(resolve));
      return { status: 200, body: { ok: true, conversationId: body.project === "proj-a" ? NEW_ID : FIRST_ID, path: null } };
    },
  });
  const first = executeOrchestratorSeatRequest(spawnRequest(), deps);
  await Bun.sleep(0);
  const second = executeOrchestratorSeatRequest({ ...spawnRequest("req_00000002"), project: "proj-b" }, deps);
  await Bun.sleep(0);
  while (releases.length) releases.shift()!();
  await Promise.all([first, second]);
  const withDirective = recorded.spawns.filter((body) => String(body.prompt).includes(ORCHESTRATOR_FIRST_RUN_DIRECTIVE)).map((body) => body.project);
  expect(withDirective).toEqual(["proj-a"]);
});

test("a rotation of the first seat carries no instruction", async () => {
  const { deps } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);
  const successors: Record<string, unknown>[] = [];
  const { deps: rotating } = dependencies({
    spawn: async (body) => { successors.push(body); return { status: 200, body: { ok: true, conversationId: FIRST_ID, path: "/tmp/successor.jsonl" } }; },
    startBoardReport: () => {},
  });
  expect((await executeOrchestratorRotation({ project: "proj-a", clientRequestId: "req_00000010" }, rotating)).status).toBe(200);
  expect(String(successors[0]!.prompt)).not.toContain(ORCHESTRATOR_FIRST_RUN_DIRECTIVE);
  expect(firstRunSeat()?.firstRun).toBeUndefined();
});

test("keeping the held mandate and adopting an existing conversation carry no instruction", async () => {
  const { deps, recorded } = dependencies();
  /* Adoption: an existing conversation is delivered the mandate, nothing is spawned. */
  expect((await executeOrchestratorSeatRequest({ project: "proj-a", mandate: "own the board", clientRequestId: "req_00000003", conversationId: OLD_ID }, deps)).status).toBe(200);
  expect(recorded.spawns).toHaveLength(0);
  expect(recorded.deliveries.every((delivery) => !delivery.text.includes(ORCHESTRATOR_FIRST_RUN_DIRECTIVE))).toBe(true);
  expect(firstRunSeat()?.firstRun).toBeUndefined();
  /* And once an installation has had a seat, a later fresh spawn is not a first run either. */
  await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000004"), project: "proj-c" }, deps);
  expect(promptOf(recorded)).not.toContain(ORCHESTRATOR_FIRST_RUN_DIRECTIVE);
});

test("an install that predates the guide is never on a first run", async () => {
  writeOnboardingMarker(applyOnboardingPatch(null, {}, AT));
  const marker = JSON.parse(fs.readFileSync(path.join(sandbox, "onboarding.json"), "utf8"));
  fs.writeFileSync(path.join(sandbox, "onboarding.json"), JSON.stringify({ ...marker, reason: "existing-install" }));
  const { deps, recorded } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);
  expect(promptOf(recorded)).not.toContain(ORCHESTRATOR_FIRST_RUN_DIRECTIVE);
  expect(firstRunSeat()?.firstRun).toBeUndefined();
});

test("a designation made by an agent never gets the instruction", async () => {
  const { deps, recorded } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps, { kind: "agent", conversationId: OLD_ID, seatEpoch: null });
  expect(promptOf(recorded)).not.toContain(ORCHESTRATOR_FIRST_RUN_DIRECTIVE);
  expect(firstRunSeat()?.firstRun).toBeUndefined();
});

test("a seat file that cannot be read grants no first run", async () => {
  damageStoredSeatRecord();
  const { deps, recorded } = dependencies();
  await executeOrchestratorSeatRequest(spawnRequest(), deps);
  expect(recorded.spawns.every((body) => !String(body.prompt).includes(ORCHESTRATOR_FIRST_RUN_DIRECTIVE))).toBe(true);
});

test("a pending replay of the first intent sends the same bytes, and a stillborn first attempt does not use the instruction up", async () => {
  let calls = 0;
  const { deps, recorded } = dependencies({
    spawn: async (body) => {
      recorded.spawns.push(body);
      calls += 1;
      if (calls === 1) return new Promise<never>(() => {});
      return { status: 200, body: { ok: true, conversationId: NEW_ID, path: null } };
    },
  });
  void executeOrchestratorSeatRequest(spawnRequest(), deps);
  await Bun.sleep(0);
  expect(orchestratorSeatFor("proj-a").pending?.firstRun).toBe(true);
  expect((await executeOrchestratorSeatRequest(spawnRequest(), deps)).status).toBe(200);
  expect(promptOf(recorded, 1)).toBe(promptOf(recorded, 0));
  expect(promptOf(recorded, 1)).toContain(ORCHESTRATOR_FIRST_RUN_DIRECTIVE);

  /* A first attempt that failed before any seat existed is not "a seat the installation had": the retry still is the first. */
  clearStoredSeatRecord();
  const failing = dependencies({ spawn: async (body) => { failing.recorded.spawns.push(body); return { status: 500, body: { error: "transient" } }; } });
  await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000009"), project: "proj-z" }, failing.deps);
  const retry = dependencies();
  await executeOrchestratorSeatRequest({ ...spawnRequest("req_00000010"), project: "proj-z" }, retry.deps);
  expect(promptOf(retry.recorded)).toContain(ORCHESTRATOR_FIRST_RUN_DIRECTIVE);
});

test("the seat card still recognises a delivered mandate that ends in the first-run instruction", () => {
  const delivered = orchestratorMandateWithRoleTable(orchestratorMandateUpgraded("own the board"), null);
  const roleTable = orchestratorRoleTable(ROLE_DEFAULTS as never);
  const record = `${delivered}\n\n${roleTable}\n\n${ORCHESTRATOR_FIRST_RUN_DIRECTIVE}`;
  expect(record).toContain(`\n\n${ORCHESTRATOR_ROLE_TABLE_HEADING}\n`);
  expect(heldMandateMatches({ conversationKey: "c", text: "own the board", ts: undefined, mandate: {} as never }, record)).toBe(true);
});

/* A seat launch whose spawn admission reserved the receipt and committed its
   membership, then refused at a later guard: custody is handed back and nothing
   was queued, so nothing will ever start it except a replay of its own key. */
function strandedSeatFixture(incumbentPath = path.join(sandbox, "incumbent.jsonl")) {
  const registry = new AgentRegistry(path.join(sandbox, "stranded-registry.json"));
  setAgentRegistryForTests(registry);
  const old = registry.ensureConversation("claude", incumbentPath, "account-a");
  beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: "stranded-incumbent",
    mode: "existing", engine: "claude", now: AT });
  const activated = completeOrchestratorSeatIntent({ project: "proj-a", clientRequestId: "stranded-incumbent",
    conversationId: old.id, path: old.generations[0]!.path, now: AT });
  if (activated.kind !== "activated") throw new Error("expected an incumbent seat");
  const reserve = (clientAttemptId: string) => {
    const begun = registry.beginSpawnRequest({ engine: "claude", cwd: sandbox, clientAttemptId, transport: "structured",
      accountId: "account-b", explicitProject: "proj-a", role: "orchestrator", launchProfile: { title: "Seat successor", model: "opus" } });
    if (begun.kind !== "created") throw new Error("expected a fresh seat reservation");
    expect(begun.receipt.membershipAdmitted).toBe(true);
    return begun.receipt;
  };
  const strand = (clientAttemptId: string) => {
    const receipt = reserve(clientAttemptId);
    expect(registry.releaseSpawnActuation(receipt.launchId, receipt.admissionOwner!).released).toBe(true);
    return registry.spawnReceiptForClientAttempt(clientAttemptId)!;
  };
  return { registry, old, reserve, strand,
    automaticReplacement: { conversationId: old.id, seatEpoch: activated.seat.seatEpoch } };
}

test.each([
  ["ended after the registry last read it", "2026-07-29T00:05:00.000Z", "end_turn", true],
  ["is still open", "2026-07-29T00:05:00.000Z", "tool_use", false],
  ["ended before a newer turn made the row busy", "2026-07-28T23:55:00.000Z", "end_turn", false],
] as const)("a launched successor takes the seat over a busy row only when the incumbent's turn %s", async (_name, recordAt, stopReason, seated) => {
  const previousClaudeHome = process.env.LLV_CLAUDE_HOME;
  process.env.LLV_CLAUDE_HOME = path.join(sandbox, "claude");
  const incumbentPath = path.join(sandbox, "claude", "projects", "-fixture", "incumbent-session.jsonl");
  fs.mkdirSync(path.dirname(incumbentPath), { recursive: true });
  const { registry, old, automaticReplacement } = strandedSeatFixture(incumbentPath);
  try {
    fs.writeFileSync(incumbentPath, [
      { type: "user", uuid: "prompt", timestamp: "2026-07-28T23:50:00.000Z", message: { role: "user", content: "coordinate" } },
      { type: "assistant", uuid: "answer", timestamp: recordAt, message: { role: "assistant", model: "claude", stop_reason: stopReason,
        content: stopReason === "end_turn" ? [{ type: "text", text: "Done." }] : [{ type: "tool_use", id: "toolu_open", name: "Read", input: {} }] } },
    ].map(record => `${JSON.stringify(record)}\n`).join(""));
    registry.reconcileConversations([{ engine: "claude", path: incumbentPath, accountId: "account-a", launchProfile: old.generations[0]!.launchProfile,
      turn: { state: "busy", source: "lifecycle", terminalAt: null }, observedAt: "2026-07-29T00:00:00.000Z" }]);
    expect(registry.seatTickConversation(old.id)?.turn.state).toBe("busy");
    const key = "stale-busy-successor";
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key,
      mode: "spawn", engine: "claude", model: "opus", automaticReplacement, now: AT });
    const { deps } = dependencies({
      launchSettlement: () => ({ kind: "settled", conversationId: NEW_ID, path: "/tmp/new.jsonl", launchId: "launch_1" }),
      automaticReplacementHold: productionSeatCommandDependencies.automaticReplacementHold,
      now: () => "2026-07-29T00:10:00.000Z",
    });
    await reconcileOrchestratorSeatLaunch("proj-a", deps);
    const seat = orchestratorSeatFor("proj-a");
    if (seated) expect(seat).toMatchObject({ pending: null, active: { conversationId: NEW_ID } });
    else expect(seat).toMatchObject({ pending: { intent: { clientRequestId: key, error: null } }, active: { conversationId: old.id } });
  } finally {
    setAgentRegistryForTests(null); registry.close();
    if (previousClaudeHome === undefined) delete process.env.LLV_CLAUDE_HOME; else process.env.LLV_CLAUDE_HOME = previousClaudeHome;
  }
});

test("the seat store keeps a provisional replacement fence through its own reader", () => {
  beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: "provisional-incumbent",
    mode: "existing", engine: "claude", now: AT });
  const activated = completeOrchestratorSeatIntent({ project: "proj-a", clientRequestId: "provisional-incumbent",
    conversationId: OLD_ID, path: "/tmp/incumbent.jsonl", now: AT });
  if (activated.kind !== "activated") throw new Error("expected an incumbent seat");
  const fence = { conversationId: OLD_ID, seatEpoch: activated.seat.seatEpoch, recheckCapacity: true as const,
    capacityPolicy: "headroom" as const, provisional: true as const };
  beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: "seat-auth-provisional",
    mode: "spawn", engine: "claude", model: "opus", automaticReplacement: fence, now: AT });
  expect(orchestratorSeatFor("proj-a").pending?.intent.automaticReplacement).toEqual(fence);
  expect(readOrchestratorSeatFile().pending["proj-a"]?.intent.automaticReplacement).toEqual(fence);
});

test("a reserved seat launch is stranded only while nothing holds its dispatch, and retirement yields to a claimant", () => {
  const { registry, reserve } = strandedSeatFixture();
  try {
    const held = reserve("stranded-held-key");
    expect(registry.spawnReceiptDispatchStranded(held)).toBe(false);
    expect(registry.retireStrandedSpawn("stranded-held-key", SEAT_LAUNCH_STRANDED_REASON)).toBe(false);
    expect(registry.releaseSpawnActuation(held.launchId, held.admissionOwner!).released).toBe(true);
    expect(registry.spawnReceiptDispatchStranded(registry.spawnReceiptForClientAttempt("stranded-held-key")!)).toBe(true);
    // A same-key replay claims it first; the later retirement leaves its launch alone.
    expect(registry.claimStartingStructuredSpawn(held.launchId).claimed).toBe(true);
    expect(registry.retireStrandedSpawn("stranded-held-key", SEAT_LAUNCH_STRANDED_REASON)).toBe(false);
    expect(registry.spawnReceiptForClientAttempt("stranded-held-key")).toMatchObject({ state: "starting", error: null });

    const lost = reserve("stranded-lost-key");
    expect(registry.releaseSpawnActuation(lost.launchId, lost.admissionOwner!).released).toBe(true);
    expect(registry.retireStrandedSpawn("stranded-lost-key", SEAT_LAUNCH_STRANDED_REASON)).toBe(true);
    expect(registry.spawnReceiptForClientAttempt("stranded-lost-key")).toMatchObject({
      state: "failed", error: SEAT_LAUNCH_STRANDED_REASON, admissionOwner: null,
    });
    expect(registry.retireStrandedSpawn("stranded-lost-key", SEAT_LAUNCH_STRANDED_REASON)).toBe(false);
    expect(registry.claimStartingStructuredSpawn(lost.launchId).claimed).toBe(false);
  } finally { setAgentRegistryForTests(null); registry.close(); }
});

test("a stranded automatic replacement holds the project only for its bound, then a fresh rotation key seats", async () => {
  const { registry, old, strand, automaticReplacement } = strandedSeatFixture();
  try {
    const key = "rotation-stranded-bound";
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key,
      mode: "spawn", engine: "claude", automaticReplacement, now: AT });
    strand(key);
    let now = "2026-07-29T00:01:00.000Z";
    const { deps, recorded } = dependencies({
      launchSettlement: productionSeatCommandDependencies.launchSettlement,
      retireStrandedLaunch: productionSeatCommandDependencies.retireStrandedLaunch,
      automaticReplacementHold: () => null,
      now: () => now,
    });
    const rotation = { project: "proj-a", cwd: sandbox, engine: "claude", clientRequestId: "rotation-after-stranded",
      expectedIncumbentSeatEpoch: automaticReplacement.seatEpoch };

    const early = await executeOrchestratorRotation(rotation, deps);
    // The refusal names what holds the seat and when it is retired by itself.
    expect(early).toMatchObject({ status: 409, body: { code: "seat_intent_in_progress", blockedBy: {
      clientRequestId: key, designatedAt: AT, automatic: true, state: "stranded", clearsAt: "2026-07-29T00:02:00.000Z",
    } } });
    expect(recorded.spawns).toEqual([]);
    expect(registry.spawnReceiptForClientAttempt(key)?.state).toBe("starting");
    expect(orchestratorSeatFor("proj-a").pending?.intent).toMatchObject({ clientRequestId: key, error: null });

    now = "2026-07-29T00:02:00.000Z";
    const later = await executeOrchestratorRotation(rotation, deps);
    expect(later.status, JSON.stringify(later.body)).toBe(200);
    expect(registry.spawnReceiptForClientAttempt(key)).toMatchObject({ state: "failed", error: SEAT_LAUNCH_STRANDED_REASON });
    const slots = orchestratorSeatFor("proj-a");
    expect(slots.history.find(entry => entry.seat.intent.clientRequestId === key)).toMatchObject({
      reason: "terminal_error", seat: { intent: { error: SEAT_LAUNCH_STRANDED_REASON, launchRetired: "stranded" } },
    });
    expect(recorded.spawns.map(body => body.clientAttemptId)).toEqual(["rotation-after-stranded"]);
    expect(slots).toMatchObject({ pending: null, active: { conversationId: NEW_ID, predecessorConversationId: old.id } });
  } finally { setAgentRegistryForTests(null); registry.close(); }
});

test("an automatic replacement replayed under its own key dispatches its stranded reservation and seats it", async () => {
  const { registry, strand, automaticReplacement } = strandedSeatFixture();
  try {
    const key = "rotation-stranded-replay";
    // The intent as the automatic rotation writes it: a frozen runtime and a Telegram selection.
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key,
      mode: "spawn", engine: "claude", model: "opus", telegramGrant: false, automaticReplacement, now: AT });
    const stranded = strand(key);
    const spawns: Record<string, unknown>[] = [];
    const { deps } = dependencies({
      launchSettlement: productionSeatCommandDependencies.launchSettlement,
      retireStrandedLaunch: productionSeatCommandDependencies.retireStrandedLaunch,
      automaticReplacementHold: () => null,
      // Long past the bound: the replay of this key still wins over retirement.
      now: () => "2026-07-29T02:00:00.000Z",
      spawn: async (body) => {
        spawns.push(body);
        const receipt = registry.spawnReceiptForClientAttempt(String(body.clientAttemptId))!;
        expect(registry.claimStartingStructuredSpawn(receipt.launchId).claimed).toBe(true);
        return { status: 202, body: { ok: true, accepted: true, conversationId: receipt.conversationId, launchId: receipt.launchId } };
      },
    });
    const replay = await executeOrchestratorRotation({ project: "proj-a", cwd: sandbox, engine: "claude", clientRequestId: key,
      expectedIncumbentSeatEpoch: automaticReplacement.seatEpoch }, deps);
    expect(replay.status, JSON.stringify(replay.body)).toBe(202);
    expect(spawns.map(body => body.clientAttemptId)).toEqual([key]);
    expect(registry.spawnReceiptForClientAttempt(key)).toMatchObject({ launchId: stranded.launchId, state: "starting", error: null });
    expect(orchestratorSeatFor("proj-a")).toMatchObject({
      pending: null, history: [], active: { conversationId: stranded.conversationId, intent: { clientRequestId: key, launchId: stranded.launchId } },
    });
  } finally { setAgentRegistryForTests(null); registry.close(); }
});

test.each(["stranded", "unreserved"] as const)("a request whose own spawn refuses after reservation re-drives it once only when %s", async outcome => {
  const { registry, reserve, automaticReplacement } = strandedSeatFixture();
  try {
    const key = `rotation-own-${outcome}`;
    const spawns: Record<string, unknown>[] = [];
    const { deps } = dependencies({
      launchSettlement: productionSeatCommandDependencies.launchSettlement,
      retireStrandedLaunch: productionSeatCommandDependencies.retireStrandedLaunch,
      spawn: async (body) => {
        spawns.push(body);
        const existing = registry.spawnReceiptForClientAttempt(String(body.clientAttemptId));
        if (!existing) {
          if (outcome === "stranded") {
            // The late admission guard refuses after membership: custody is released.
            const receipt = reserve(String(body.clientAttemptId));
            expect(registry.releaseSpawnActuation(receipt.launchId, receipt.admissionOwner!).released).toBe(true);
          }
          return { status: 500, body: { ok: false, error: "seat rotation account or authority changed before reservation" } };
        }
        expect(registry.claimStartingStructuredSpawn(existing.launchId).claimed).toBe(true);
        return { status: 200, body: { ok: true, conversationId: existing.conversationId, path: "/tmp/new.jsonl", launchId: existing.launchId } };
      },
    });
    const result = await executeOrchestratorRotation({ project: "proj-a", cwd: sandbox, engine: "claude", clientRequestId: key,
      expectedIncumbentSeatEpoch: automaticReplacement.seatEpoch }, deps);
    if (outcome === "unreserved") {
      expect(result.status).toBe(500);
      expect(spawns).toHaveLength(1);
      expect(orchestratorSeatFor("proj-a").history.at(-1)).toMatchObject({ reason: "terminal_error", seat: { intent: { clientRequestId: key } } });
      return;
    }
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(spawns.map(body => body.clientAttemptId)).toEqual([key, key]);
    const receipt = registry.spawnReceiptForClientAttempt(key)!;
    expect(orchestratorSeatFor("proj-a")).toMatchObject({
      pending: null, history: [], active: { conversationId: receipt.conversationId, intent: { clientRequestId: key, error: null } },
    });
  } finally { setAgentRegistryForTests(null); registry.close(); }
});

test("a started replacement waits on unverified capacity for as long as it lasts and fails only on an affirmative refusal", async () => {
  const previousClaudeHome = process.env.LLV_CLAUDE_HOME;
  process.env.LLV_CLAUDE_HOME = path.join(sandbox, "legacy-claude");
  const { createManagedClaudeAccount } = await import("@/lib/accounts/claude");
  const { bindAccountToProject } = await import("@/lib/accounts/projectBindings");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const registry = new AgentRegistry(path.join(sandbox, "unverified-registry.json"));
  setAgentRegistryForTests(registry);
  try {
    const [target, fallback] = ["unverified-primary", "unverified-fallback"].map(id => {
      const account = createManagedClaudeAccount(id, undefined, { id });
      fs.writeFileSync(path.join(account.home, ".credentials.json"), "{}", { mode: 0o600 });
      expect(bindAccountToProject("claude", account.id, "proj-a", () => AT, id === "unverified-fallback").ok).toBe(true);
      return account.id;
    });
    const old = registry.ensureConversation("claude", path.join(sandbox, "incumbent.jsonl"), target!);
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: "unverified-incumbent",
      mode: "existing", engine: "claude", now: AT });
    const activated = completeOrchestratorSeatIntent({ project: "proj-a", clientRequestId: "unverified-incumbent",
      conversationId: old.id, path: old.generations[0]!.path, now: AT });
    if (activated.kind !== "activated") throw new Error("expected an incumbent seat");
    const key = "unverified-replacement";
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key, mode: "spawn",
      engine: "claude", model: "opus", now: AT, automaticReplacement: { conversationId: old.id, seatEpoch: activated.seat.seatEpoch,
        recheckCapacity: true, capacityPolicy: "quota" } });
    const begun = registry.beginSpawnRequest({ engine: "claude", cwd: sandbox, clientAttemptId: key, transport: "structured",
      accountId: target!, explicitProject: "proj-a", role: "orchestrator", launchProfile: emptyLaunchProfile({ cwd: sandbox, project: "proj-a", model: "opus", title: "Seat successor" }) });
    if (begun.kind !== "created") throw new Error("expected a seat reservation");
    const successorPath = path.join(sandbox, "unverified-successor.jsonl");
    fs.writeFileSync(successorPath, "");
    registry.settleSpawn(begun.receipt.launchId, { key: { engine: "claude", sessionId: "unverified-successor" }, artifactPath: successorPath,
      cwd: sandbox, accountId: target!, launchProfile: begun.receipt.launchProfile, status: "idle", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null });
    // The target's only reading is older than the freshness window; the fallback is spent.
    const observed = (accountId: string, weekly: number, at: number) => ({
      engine: "claude" as const, accountId, authenticated: true, observedAt: new Date(at).toISOString(), authCheckedAt: new Date(at).toISOString(),
      limits: { session: { usedPercent: 20, resetsAt: null }, weekly: { usedPercent: weekly, resetsAt: null }, plan: null, capturedAt: at / 1000 },
      provenance: { source: "live" as const, reason: null, staleSince: null }, bootId: "fixture",
    });
    registry.recordQuotaObservations([observed(target!, 20, Date.parse(AT) - 10 * 60_000), observed(fallback!, 100, Date.parse(AT))]);
    let now = "2026-07-29T00:01:00.000Z";
    const { deps } = dependencies({
      launchSettlement: productionSeatCommandDependencies.launchSettlement,
      automaticReplacementHold: () => null,
      resolvedConversation: () => null,
      now: () => now,
    });
    await reconcileOrchestratorSeatLaunch("proj-a", deps);
    expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: { conversationId: old.id }, pending: { intent: { clientRequestId: key, error: null } }, history: [] });
    // However long the evidence stays unverified, the launch that already ran
    // keeps its intent: only an affirmative refusal or a launch failure ends it.
    for (const later of ["2026-07-29T00:10:00.000Z", "2026-07-29T02:00:00.000Z"]) {
      now = later;
      await reconcileOrchestratorSeatLaunch("proj-a", deps);
      expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: { conversationId: old.id },
        pending: { intent: { clientRequestId: key, error: null } }, history: [] });
    }
    // An affirmative reading — the target's own fresh window is spent — ends it.
    registry.recordQuotaObservations([observed(target!, 100, Date.parse(now)), observed(fallback!, 100, Date.parse(now))]);
    await reconcileOrchestratorSeatLaunch("proj-a", deps);
    expect(orchestratorSeatFor("proj-a")).toMatchObject({ active: { conversationId: old.id }, pending: null });
    expect(orchestratorSeatFor("proj-a").history.at(-1)).toMatchObject({ reason: "terminal_error", seat: { intent: {
      clientRequestId: key, error: "The automatic replacement account no longer has verified, allowed quota capacity.",
    } } });
  } finally {
    setAgentRegistryForTests(null);
    registry.close();
    if (previousClaudeHome === undefined) delete process.env.LLV_CLAUDE_HOME; else process.env.LLV_CLAUDE_HOME = previousClaudeHome;
  }
});

test("a stuck intent closes with its reason only for its own seat, Legatus or the operator, guarded by epoch and key", async () => {
  const { registry, old, strand, automaticReplacement } = strandedSeatFixture();
  try {
    const key = "rotation-stuck-close";
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key,
      mode: "spawn", engine: "claude", automaticReplacement, now: AT });
    strand(key);
    const pendingEpoch = orchestratorSeatFor("proj-a").pending!.seatEpoch;
    const { deps } = dependencies({
      launchSettlement: productionSeatCommandDependencies.launchSettlement,
      retireStrandedLaunch: productionSeatCommandDependencies.retireStrandedLaunch,
      retireUnconsumedLaunch: productionSeatCommandDependencies.retireUnconsumedLaunch,
      now: () => "2026-07-29T00:01:00.000Z",
    });
    const reason = "Closed from the seat panel: its launch never started.";
    const body = (overrides: Record<string, unknown> = {}) => ({ project: "proj-a",
      closeStuckIntent: { clientRequestId: key, seatEpoch: pendingEpoch, reason, ...overrides } });
    const untouched = () => expect(orchestratorSeatFor("proj-a").pending?.intent).toMatchObject({ clientRequestId: key, error: null });

    expect(await closeStuckSeatIntent(body(), { kind: "other" }, deps)).toMatchObject({ status: 403, body: { code: "close_stuck_intent_forbidden" } });
    expect(await closeStuckSeatIntent(body(), { kind: "agent", conversationId: "conversation_worker" }, deps))
      .toMatchObject({ status: 403, body: { code: "close_stuck_intent_forbidden" } });
    expect(await closeStuckSeatIntent(body({ seatEpoch: pendingEpoch + 1 }), { kind: "operator" }, deps))
      .toMatchObject({ status: 409, body: { code: "stuck_intent_mismatch", pending: { clientRequestId: key, seatEpoch: pendingEpoch } } });
    expect(await closeStuckSeatIntent(body({ clientRequestId: "another-intent" }), { kind: "operator" }, deps))
      .toMatchObject({ status: 409, body: { code: "stuck_intent_mismatch" } });
    expect(await closeStuckSeatIntent(body({ reason: " " }), { kind: "operator" }, deps)).toMatchObject({ status: 400 });
    untouched();
    expect(registry.spawnReceiptForClientAttempt(key)?.state).toBe("starting");

    // The project's own seat closes it, inside the automatic bound too.
    const closed = await closeStuckSeatIntent(body(), { kind: "agent", conversationId: old.id }, deps);
    expect(closed).toMatchObject({ status: 200, body: { ok: true, closed: true } });
    expect(registry.spawnReceiptForClientAttempt(key)).toMatchObject({ state: "failed", error: reason });
    expect(orchestratorSeatFor("proj-a")).toMatchObject({ pending: null, active: { conversationId: old.id } });
    // The human reason is the error; the guarded retirement is recorded apart from it.
    expect(orchestratorSeatFor("proj-a").history.at(-1)).toMatchObject({ reason: "terminal_error",
      seat: { seatEpoch: pendingEpoch, intent: { clientRequestId: key, error: reason, launchRetired: "stranded" } } });
    // A replay of the same close answers the record it left.
    expect(await closeStuckSeatIntent(body(), { kind: "operator" }, deps)).toMatchObject({ status: 200, body: { closed: true, replayed: true } });
  } finally { setAgentRegistryForTests(null); registry.close(); }
});

test("a stuck-intent close is refused while the intent's launch is live, and Legatus may close an intent with no launch", async () => {
  const { registry, reserve, automaticReplacement } = strandedSeatFixture();
  try {
    const key = "rotation-live-close";
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key,
      mode: "spawn", engine: "claude", automaticReplacement, now: AT });
    reserve(key);
    const { deps } = dependencies({
      launchSettlement: productionSeatCommandDependencies.launchSettlement,
      retireStrandedLaunch: productionSeatCommandDependencies.retireStrandedLaunch,
      now: () => "2026-07-29T02:00:00.000Z",
    });
    const pendingEpoch = orchestratorSeatFor("proj-a").pending!.seatEpoch;
    const live = await closeStuckSeatIntent({ project: "proj-a", closeStuckIntent: { clientRequestId: key, seatEpoch: pendingEpoch, reason: "stuck" } },
      { kind: "operator" }, deps);
    expect(live).toMatchObject({ status: 409, body: { code: "stuck_intent_launch_live", blockedBy: { state: "launching", closable: false } } });
    expect(registry.spawnReceiptForClientAttempt(key)?.state).toBe("starting");
    expect(orchestratorSeatFor("proj-a").pending?.intent).toMatchObject({ clientRequestId: key, error: null });
    expect(failOrchestratorSeatIntent("proj-a", key, "fixture cleanup", AT)).not.toBeNull();

    // Legatus: its own designation, then a delivery intent on proj-a that holds no launch.
    const legatus = await executeLegatusSeatRequest({ cwd: sandbox, clientRequestId: "legatus-closer" }, () => true, dependencies({ resolveProject: undefined }).deps);
    expect(legatus.status, JSON.stringify(legatus.body)).toBe(200);
    const legatusConversation = String((legatus.body.seat as { conversationId: string }).conversationId);
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: "existing-stuck",
      mode: "existing", engine: "claude", now: AT });
    const existingEpoch = orchestratorSeatFor("proj-a").pending!.seatEpoch;
    const closed = await closeStuckSeatIntent({ project: "proj-a", closeStuckIntent: { clientRequestId: "existing-stuck", seatEpoch: existingEpoch,
      reason: "Legatus closed a delivery that never landed." } }, { kind: "agent", conversationId: legatusConversation }, deps);
    expect(closed).toMatchObject({ status: 200, body: { closed: true } });
    expect(orchestratorSeatFor("proj-a").history.at(-1)).toMatchObject({ reason: "terminal_error",
      seat: { intent: { clientRequestId: "existing-stuck", error: "Legatus closed a delivery that never landed." } } });
    expect(orchestratorSeatFor("proj-a").history.at(-1)!.seat.intent.launchRetired).toBeUndefined();
  } finally { setAgentRegistryForTests(null); registry.close(); }
});

test("a launch still recording its membership is never retired by a read or a close, and that same launch finishes", async () => {
  const { registry, automaticReplacement } = strandedSeatFixture();
  const key = "rotation-admitting";
  beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key,
    mode: "spawn", engine: "claude", automaticReplacement, now: AT });
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const write = registry.accountMutationWrite.bind(registry);
  const held = spyOn(registry, "accountMutationWrite").mockImplementation((async (...args: Parameters<typeof write>) => {
    // Pause the fresh admission at its membership write.
    if (args[0] === "spawn membership record") { reached.resolve(); await gate.promise; }
    return write(...args);
  }) as typeof write);
  try {
    const admission = registry.beginSpawnRequestAsync({ engine: "claude", cwd: sandbox, clientAttemptId: key, transport: "structured",
      accountId: "account-b", explicitProject: "proj-a", role: "orchestrator", launchProfile: { title: "Seat successor", model: "opus" } });
    await reached.promise;
    expect(registry.spawnReceiptForClientAttempt(key)).toMatchObject({ state: "starting", membershipAdmitted: false });
    // Long past every read grace: only the live admission keeps the intent.
    const { deps } = dependencies({
      launchSettlement: productionSeatCommandDependencies.launchSettlement,
      retireUnconsumedLaunch: productionSeatCommandDependencies.retireUnconsumedLaunch,
      retireStrandedLaunch: productionSeatCommandDependencies.retireStrandedLaunch,
      now: () => "2026-07-29T00:05:00.000Z",
    });
    expect(deps.launchSettlement({ launchId: null, clientRequestId: key })).toEqual({ kind: "unknown", admitting: true });
    await reconcileOrchestratorSeatLaunch("proj-a", deps);
    expect(orchestratorSeatFor("proj-a").pending?.intent).toMatchObject({ clientRequestId: key, error: null });
    const pendingEpoch = orchestratorSeatFor("proj-a").pending!.seatEpoch;
    expect(await closeStuckSeatIntent({ project: "proj-a", closeStuckIntent: { clientRequestId: key, seatEpoch: pendingEpoch, reason: "stuck" } },
      { kind: "operator" }, deps)).toMatchObject({ status: 409, body: { code: "stuck_intent_launch_live",
      blockedBy: { state: "launching", closable: false } } });
    // The compare-and-set itself refuses a live admission.
    expect(registry.retireUnconsumedSpawn(key, "stuck", { fenceLiveAdmission: true })).toBe(false);
    expect(registry.spawnReceiptForClientAttempt(key)).toMatchObject({ state: "starting", error: null });

    gate.resolve();
    expect((await admission).kind).toBe("created");
    expect(registry.spawnReceiptForClientAttempt(key)).toMatchObject({ state: "starting", membershipAdmitted: true, error: null });
    expect(orchestratorSeatFor("proj-a").pending?.intent).toMatchObject({ clientRequestId: key, error: null });
    expect(orchestratorSeatFor("proj-a").history.some(entry => entry.seat.intent.clientRequestId === key)).toBe(false);
  } finally {
    gate.resolve();
    held.mockRestore();
    setAgentRegistryForTests(null);
    registry.close();
  }
});

test("unreadable launch state refuses a close with 409 and still names the refusal of a rotation", async () => {
  const { registry, strand, automaticReplacement } = strandedSeatFixture();
  try {
    const key = "rotation-unreadable";
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key,
      mode: "spawn", engine: "claude", automaticReplacement, now: AT });
    strand(key);
    const { deps } = dependencies({
      launchSettlement: () => { throw new Error("registry read failed"); },
      now: () => "2026-07-29T00:01:00.000Z",
    });
    const pendingEpoch = orchestratorSeatFor("proj-a").pending!.seatEpoch;
    expect(await closeStuckSeatIntent({ project: "proj-a", closeStuckIntent: { clientRequestId: key, seatEpoch: pendingEpoch, reason: "stuck" } },
      { kind: "operator" }, deps)).toMatchObject({ status: 409, body: { ok: false, code: "stuck_intent_launch_live", retryable: true } });
    expect(orchestratorSeatFor("proj-a").pending?.intent).toMatchObject({ clientRequestId: key, error: null });
    expect(registry.spawnReceiptForClientAttempt(key)?.state).toBe("starting");
  } finally { setAgentRegistryForTests(null); registry.close(); }
});

test("a stranded launch a replay claimed and then failed is recorded as tried, never as never dispatched", async () => {
  const { registry, strand, automaticReplacement } = strandedSeatFixture();
  try {
    const key = "rotation-claimed-then-failed";
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key,
      mode: "spawn", engine: "claude", automaticReplacement, now: AT });
    const stranded = strand(key);
    // A same-key replay wins custody; the guarded retirement then refuses.
    expect(registry.claimStartingStructuredSpawn(stranded.launchId).claimed).toBe(true);
    expect(await productionSeatCommandDependencies.retireStrandedLaunch!(key, SEAT_LAUNCH_STRANDED_REASON)).toBe(false);
    expect(registry.failSpawn(stranded.launchId, "structured spawn failed: host exited")).toBe(true);
    const { deps } = dependencies({
      launchSettlement: productionSeatCommandDependencies.launchSettlement,
      retireStrandedLaunch: productionSeatCommandDependencies.retireStrandedLaunch,
      now: () => "2026-07-29T00:05:00.000Z",
    });
    await reconcileOrchestratorSeatLaunch("proj-a", deps);
    const entry = orchestratorSeatFor("proj-a").history.find(row => row.seat.intent.clientRequestId === key);
    expect(entry).toMatchObject({ reason: "terminal_error", seat: { intent: { error: "structured spawn failed: host exited" } } });
    expect(entry!.seat.intent.launchRetired).toBeUndefined();
    expect(seatLaunchNeverDispatched(entry!.seat.intent)).toBe(false);
    // A person's close text that happens to match the automatic reason proves nothing either.
    const closedByPerson = { ...entry!.seat.intent, error: SEAT_LAUNCH_STRANDED_REASON };
    expect(seatLaunchNeverDispatched(closedByPerson)).toBe(false);
  } finally { setAgentRegistryForTests(null); registry.close(); }
});

test("the seat read still shows a stranded intent at one minute, and the panel offers to close it then", async () => {
  const { registry, strand, automaticReplacement } = strandedSeatFixture();
  try {
    const key = "rotation-panel-window";
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key,
      mode: "spawn", engine: "claude", automaticReplacement, now: AT });
    strand(key);
    const now = "2026-07-29T00:01:00.000Z";
    const { deps } = dependencies({
      launchSettlement: productionSeatCommandDependencies.launchSettlement,
      retireStrandedLaunch: productionSeatCommandDependencies.retireStrandedLaunch,
      retireUnconsumedLaunch: productionSeatCommandDependencies.retireUnconsumedLaunch,
      now: () => now,
    });
    // What the seat route does before it answers: reconcile, then read the slots and the blocker.
    await reconcileOrchestratorSeatLaunch("proj-a", deps);
    const { active, pending } = orchestratorSeatFor("proj-a");
    expect(pending?.intent).toMatchObject({ clientRequestId: key, error: null });
    const pendingBlocker = seatTransitionBlocker(pending!, deps);
    expect(pendingBlocker).toMatchObject({ state: "stranded", closable: true, clearsAt: "2026-07-29T00:02:00.000Z" });
    const read = parseSeatStatus(JSON.parse(JSON.stringify({ seat: active, pending, pendingBlocker, exists: true })));
    expect(stuckSeatIntent(read, Date.parse(now))).toMatchObject({ clientRequestId: key, state: "stranded", seatEpoch: pending!.seatEpoch });
    expect(stuckSeatIntent(read, Date.parse("2026-07-29T00:00:10.000Z"))).toBeNull();
  } finally { setAgentRegistryForTests(null); registry.close(); }
});

test("a rotation key that already names another project's seat change is refused, so a recovered repeat rotates nothing else", async () => {
  const { registry, automaticReplacement } = strandedSeatFixture();
  try {
    const key = "rotation-pinned-key";
    beginOrchestratorSeatIntent({ project: "proj-a", mandate: "Coordinate the board.", clientRequestId: key,
      mode: "spawn", engine: "claude", automaticReplacement, now: AT });
    const { deps, recorded } = dependencies({ now: () => "2026-07-29T00:01:00.000Z" });
    const elsewhere = await executeOrchestratorRotation({ project: "proj-b", cwd: sandbox, engine: "claude", clientRequestId: key }, deps);
    expect(elsewhere).toMatchObject({ status: 409, body: { code: "idempotency_conflict", admission: "refused" } });
    expect(recorded.spawns).toEqual([]);
    expect(orchestratorSeatFor("proj-b")).toMatchObject({ active: null, pending: null });
    expect(orchestratorSeatFor("proj-a").pending?.intent).toMatchObject({ clientRequestId: key, error: null });
  } finally { setAgentRegistryForTests(null); registry.close(); }
});
