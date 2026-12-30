import { afterEach, beforeEach, setSystemTime } from "bun:test";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { claudeTranscriptPath } from "@/lib/agent/transcript";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { sharedClaudeProjectsRoot } from "@/lib/accounts/claude";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR } from "@/lib/runtime/structuredDeliveryQueue";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { RuntimeJournal } from "@/runtime-host/journal";
import type { SpawnReceipt } from "@/lib/agent/registry";
import { expect, test, path, fs, harness, create, REMOTE_BRANCH, engineModule, patchPipeline, tickPipelines,
  loadPipelines, AgentRegistry, setAgentRegistryForTests, defaultPipelinePorts, type AgentRegistryType } from "./engine.fixture";

/* A stage launch whose first message the delivery queue left "unverified"
   (an earlier executor wrote the delivering fence and nobody learned the
   outcome) never receives the journal's lost fence: the journal settles it
   uncertain. When the recipient provably never started, retry-stage must
   still be able to replace the launch; any started-turn evidence keeps it. */

const NOW = "2026-12-18T08:40:00.000Z";
beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => setSystemTime());

type Evidence = "never-started" | "prompted-transcript" | "prompted-other-root" | "journal-turn"
  | "other-namespace" | "other-namespace-owner" | "other-namespace-survivor" | "missing-process" | "incomplete" | "missing-entry" | "wrong-launch" | "live-host" | "still-delivering" | "acknowledged" | "codex";

let sessionSequence = 0;
const sessionIdFor = (n: number) => ["70000000", "0000", "4000", "8000", String(n).padStart(12, "0")].join("-");

async function exitedProcess() {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  const identity = captureProcessIdentity(child.pid);
  child.kill("SIGKILL");
  await child.exited;
  expect(processIdentityStatus(identity)).toBe("dead");
  return identity;
}

function claudePrompt(transcript: string, sessionId: string, cwd: string) {
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: "user", uuid: "prompt-1", parentUuid: null, sessionId, cwd,
    timestamp: "2026-12-18T08:31:56.000Z", message: { role: "user", content: "Build the fixture" } })}\n`);
}

interface Launch { registry: AgentRegistryType; journal: RuntimeJournal; client: RuntimeHostClient; root: string;
  claudeHome: string; live: Bun.Subprocess | null; close(): Promise<void> }

function environment(): Launch {
  const root = fs.mkdtempSync(path.join(process.env.LLV_STATE_DIR!, "unverified-first-message-"));
  const claudeHome = path.join(root, "claude-home");
  const previousClaudeHome = process.env.LLV_CLAUDE_HOME;
  process.env.LLV_CLAUDE_HOME = claudeHome;
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true, now: () => Date.parse(NOW) });
  const client = {
    operationStatus: async (id: string) => journal.operationResult(id),
    launchDispatchEvidence: async (conversationId: string, launchId: string, messageId: string) =>
      journal.launchDispatchEvidence(conversationId, launchId, messageId),
    snapshot: async () => journal.snapshot(), events: async (after: number) => journal.replay(after),
  } as RuntimeHostClient;
  setAgentRegistryForTests(registry);
  const launch: Launch = { registry, journal, client, root, claudeHome, live: null, async close() {
    if (launch.live && launch.live.exitCode === null && launch.live.signalCode === null) {
      launch.live.kill("SIGKILL"); await launch.live.exited;
    }
    setAgentRegistryForTests(null); registry.close(); journal.close();
    if (previousClaudeHome === undefined) delete process.env.LLV_CLAUDE_HOME;
    else process.env.LLV_CLAUDE_HOME = previousClaudeHome;
    fs.rmSync(root, { recursive: true, force: true });
  } };
  return launch;
}

/** Stage, admit and fail one launch the way the delivery queue leaves it. */
async function failUnverified(launch: Launch, receipt: SpawnReceipt, cwd: string, evidence: Evidence,
  messageState: "delivering" | "uncertain" | "delivered" = evidence === "still-delivering" ? "delivering"
    : evidence === "acknowledged" ? "delivered" : "uncertain") {
  const { registry, journal } = launch;
  const engine = evidence === "codex" ? "codex" as const : "claude" as const;
  const sessionId = sessionIdFor(++sessionSequence);
  const key = { engine, sessionId };
  const artifactPath = engine === "claude" ? claudeTranscriptPath(cwd, sessionId, path.join(launch.claudeHome, "projects"))
    : path.join(launch.root, "codex-home", "sessions", "2026", "12", "18", `rollout-2026-12-18T08-31-30-${sessionId}.jsonl`);
  let hostProcess = await exitedProcess();
  if (evidence === "live-host" || evidence === "missing-process") {
    launch.live = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
    hostProcess = captureProcessIdentity(launch.live.pid);
  }
  expect(registry.stageStructuredSpawn(receipt.launchId, {
    key, artifactPath, cwd, accountId: null, launchProfile: emptyLaunchProfile({ cwd }),
    status: "idle", host: null, pendingAction: "spawn", claimEpoch: 1, structuredHostOperationId: receipt.launchId,
    claimOwner: `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`,
    structuredHost: { kind: engine === "claude" ? "claude-broker" : "codex-app-server", endpoint: "stdio:fixture",
      process: evidence === "missing-process" ? null : evidence === "incomplete" ? { ...hostProcess, startIdentity: null } : hostProcess,
      eventCursor: 0, protocolVersion: null, writerClaimEpoch: 1, activeTurnRef: null,
      pendingAttention: [], activeFlags: [] },
  }).kind).toBe("settled");
  const { launchId, conversationId } = receipt;
  journal.executeOperation({ kind: "spawn", operationId: launchId, idempotencyKey: launchId,
    conversationId, engine, cwd, prompt: "Build the fixture" });
  const messageId = `spawn_message_${launchId}`;
  // The host was up when the first message was admitted and died afterwards.
  journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
    conversationId, sessionKey: key, hostKind: engine === "claude" ? "claude-broker" : "codex-app-server",
    host: "hosted", turn: "idle", provenance: "structured", capabilities: { steer: true, structuredAttention: true },
  } });
  journal.executeOperation({ kind: "send", operationId: messageId, idempotencyKey: `spawn_${launchId}`,
    conversationId, text: "Build the fixture", policy: "queue" });
  journal.transitionOperation(messageId, "delivering");
  if (messageState === "uncertain") journal.transitionOperation(messageId, "uncertain", { reason: DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR });
  if (messageState === "delivered") journal.transitionOperation(messageId, "delivered");
  journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status",
    payload: { conversationId, host: "dead", turn: "idle" } });
  if (evidence === "journal-turn") {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "turn-started",
      payload: { conversationId, turnId: "fixture-turn" } });
  }
  if (evidence === "prompted-transcript") claudePrompt(artifactPath, sessionId, cwd);
  if (evidence === "prompted-other-root") {
    claudePrompt(path.join(sharedClaudeProjectsRoot(), path.basename(path.dirname(artifactPath)), `${sessionId}.jsonl`), sessionId, cwd);
  }
  expect(registry.failStructuredSpawn(launchId, DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR,
    evidence === "live-host" ? { retainRegisteredHost: true } : {}).claimed).toBe(true);
  // The launch call returns and releases its admission, as the production adapter does.
  expect(registry.releaseStructuredSpawnAdmissionOwner(launchId, receipt.admissionOwner!).released).toBe(true);
  if (evidence === "wrong-launch" || evidence === "missing-entry") {
    const file = path.join(launch.root, "registry.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (evidence === "missing-entry") data.entries = {};
    else data.entries[Object.keys(data.entries)[0]!].structuredHostOperationId = "different-launch";
    fs.writeFileSync(file, JSON.stringify(data));
  }
  if (evidence.startsWith("other-namespace")) {
    // The same exited pid, recorded by a process in another PID namespace of
    // this boot: nothing read here can prove that one gone.
    const file = path.join(launch.root, "registry.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const elsewhere = { ...hostProcess, bootEpoch: hostProcess.bootEpoch!.replace(/:pidns:.*$/, ":pidns:pid:[1]") };
    const entry = Object.values(data.entries)[0] as { hostExitProcess?: unknown; structuredTerminationSurvivors?: unknown;
      structuredHost: { process?: unknown; exitProcess?: unknown } | null };
    if (evidence === "other-namespace-owner") data.receipts[launchId].admissionOwner = elsewhere;
    else if (evidence === "other-namespace-survivor") entry.structuredTerminationSurvivors = [elsewhere];
    else {
      const host = entry.structuredHost;
      let moved = 0;
      if (entry.hostExitProcess) { entry.hostExitProcess = elsewhere; moved++; }
      for (const role of ["process", "exitProcess"] as const) if (host?.[role]) { host[role] = elsewhere; moved++; }
      expect(moved).toBeGreaterThan(0);
    }
    fs.writeFileSync(file, JSON.stringify(data));
  }
  return { artifactPath, messageId, sessionId };
}

test.each(["never-started", "prompted-transcript", "prompted-other-root", "journal-turn", "live-host", "still-delivering", "acknowledged", "codex"] as const)
("an unverified first message is retry-safe only when the recipient never started: %s", async evidence => {
  const launch = environment();
  try {
    const cwd = path.join(launch.root, "worktree");
    fs.mkdirSync(cwd);
    const begun = beginLegacySpawnFixture(launch.registry, { engine: evidence === "codex" ? "codex" : "claude", cwd,
      transport: "structured", launchProfile: emptyLaunchProfile({ cwd }) });
    if (begun.kind !== "created") throw new Error("fixture admission failed");
    const { artifactPath } = await failUnverified(launch, begun.receipt, cwd, evidence);
    expect(launch.registry.spawnReceipt(begun.receipt.launchId)).toMatchObject({ state: "failed",
      error: DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR, artifactPath });
    const ports = defaultPipelinePorts({ spawnRecoveryClient: () => launch.client });
    expect(await ports.unpublishedLaunchRetrySafe!(begun.receipt.launchId)).toBe(evidence === "never-started");
    // The proof is a read: the original receipt and its journal record stay as they were.
    expect(launch.registry.spawnReceipt(begun.receipt.launchId)).toMatchObject({ state: "failed", launchId: begun.receipt.launchId });
    expect(launch.journal.operationResult(`spawn_message_${begun.receipt.launchId}`)?.receipt.status)
      .toBe(evidence === "still-delivering" ? "delivering" : evidence === "acknowledged" ? "delivered" : "uncertain");
  } finally { await launch.close(); }
});

test("a turn starting during the read or a cancelled read never proves an unverified first message safe", async () => {
  const launch = environment();
  try {
    const cwd = path.join(launch.root, "worktree");
    fs.mkdirSync(cwd);
    const begun = beginLegacySpawnFixture(launch.registry, { engine: "claude", cwd, transport: "structured",
      launchProfile: emptyLaunchProfile({ cwd }) });
    if (begun.kind !== "created") throw new Error("fixture admission failed");
    const { artifactPath, sessionId } = await failUnverified(launch, begun.receipt, cwd, "never-started");
    const evidence = launch.client.launchDispatchEvidence!.bind(launch.client);
    // A turn that starts while the proof is reading must withdraw it.
    let raced = 0;
    launch.client.launchDispatchEvidence = async (...args) => {
      const answer = await evidence(...args);
      if (!fs.existsSync(artifactPath)) { raced++; claudePrompt(artifactPath, sessionId, cwd); }
      return answer;
    };
    const ports = defaultPipelinePorts({ spawnRecoveryClient: () => launch.client });
    expect(await ports.unpublishedLaunchRetrySafe!(begun.receipt.launchId)).toBe(false);
    expect(raced).toBe(1);
    fs.rmSync(artifactPath);
    launch.client.launchDispatchEvidence = evidence;
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await ports.unpublishedLaunchRetrySafe!(begun.receipt.launchId, cancelled.signal)).toBe(false);
    // The same unchanged evidence read without cancellation proves it.
    expect(await ports.unpublishedLaunchRetrySafe!(begun.receipt.launchId)).toBe(true);
  } finally { await launch.close(); }
});

for (const evidence of ["never-started", ...(process.platform === "linux"
  ? ["other-namespace", "other-namespace-owner", "other-namespace-survivor"] as const : []), "prompted-transcript", "missing-process", "missing-entry", "wrong-launch", "incomplete"] as const) {
  test(`retry-stage after an unverified first message requires positive recipient exit proof (${evidence})`, async () => {
    const launch = environment();
    const h = harness();
    h.ports.now = () => NOW;
    const production = defaultPipelinePorts({ spawnRecoveryClient: () => launch.client });
    Object.assign(h.ports, { spawnReceipt: production.spawnReceipt, claimSpawnRetry: production.claimSpawnRetry,
      stopStageAgent: production.stopStageAgent, failStoppedStageLaunch: production.failStoppedStageLaunch,
      unpublishedLaunchRetrySafe: production.unpublishedLaunchRetrySafe,
      retireInterruptedStageLaunch: production.retireInterruptedStageLaunch });
    try {
      const lane = await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" },
        engine: "claude", model: "opus", access: "read-only", prompt: "Build the fixture", next: null }] as never, REMOTE_BRANCH);
      const spawn = h.ports.spawnAgent;
      let tries = 0;
      let original = "";
      let messageId = "";
      h.ports.spawnAgent = async (input, reserved, ...rest) => {
        if (++tries > 1) return spawn(input, reserved, ...rest);
        const begun = beginLegacySpawnFixture(launch.registry, { engine: "claude", cwd: input.cwd, transport: "structured",
          clientAttemptId: input.clientAttemptId, memberships: [input.membership], launchProfile: emptyLaunchProfile({ cwd: input.cwd }) });
        if (begun.kind !== "created") throw new Error("fixture admission failed");
        original = begun.receipt.launchId;
        await reserved(begun.receipt);
        // The first pass sees the delivering fence: dispatch may still be in flight.
        ({ messageId } = await failUnverified(launch, begun.receipt, input.cwd, evidence, "delivering"));
        h.ports.spawnReceipt = defaultPipelinePorts({ spawnRecoveryClient: () => launch.client }).spawnReceipt;
        throw new Error(DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR);
      };
      await tickPipelines([], h.ports);
      await engineModule.drainStageActivations(h.ports);
      const row = () => loadPipelines().find(item => item.id === lane.id)!;
      expect(tries).toBe(1);
      expect(row().state, row().stateDetail ?? "").toBe("needs_decision");
      expect(row().runs[0]!.attempts.at(-1)).toMatchObject({ launchId: original });

      // A later executor settles the journal record uncertain, as it did in the observed case.
      launch.journal.transitionOperation(messageId, "uncertain", { reason: DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR });
      const result = await patchPipeline(lane.id, { action: "retry-stage" }, h.ports);
      if (evidence === "never-started") {
        expect(result).not.toHaveProperty("error");
        await tickPipelines([], h.ports);
        await engineModule.drainStageActivations(h.ports);
        expect(tries).toBe(2);
        const attempts = row().runs[0]!.attempts;
        expect(attempts).toHaveLength(2);
        expect(attempts[0]).toMatchObject({ n: 1, state: "failed", launchId: original });
        expect(attempts[1]).toMatchObject({ n: 2, state: "running" });
        expect(attempts[1]!.launchId).not.toBe(original);
        expect(row().state).toBe("running");
      } else {
        expect(result).toMatchObject({ status: 409, error: expect.stringContaining("cannot prove no dispatch began") });
        await tickPipelines([], h.ports);
        await engineModule.drainStageActivations(h.ports);
        expect(tries).toBe(1);
        expect(row().runs[0]!.attempts).toHaveLength(1);
        expect(row().runs[0]!.attempts.at(-1)).toMatchObject({ launchId: original });
        expect(row().state).toBe("needs_decision");
      }
      expect(launch.registry.spawnReceipt(original)).toMatchObject({ state: "failed" });
    } finally { await launch.close(); }
  });
}
