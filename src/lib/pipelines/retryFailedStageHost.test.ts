import { expect, test, fs, os, path, harness, create, loadPipelines, savePipelines, rawPatchPipeline, tickPipelines, engineModule,
  defaultPipelinePorts, AgentRegistry, setAgentRegistryForTests, recoveryReport, type PipelinePorts } from "./engine.fixture";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { bindStructuredDeliveryQueue } from "@/lib/runtime/structuredDeliveryController";
import { runtimeHostClient } from "@/lib/runtime/client";
import { RuntimeJournal } from "../../runtime-host/journal";
import { RuntimeHost } from "../../runtime-host/host";
import { serveRuntimeHost } from "../../runtime-host/socket";

/**
 * Retry of a failed stage whose agent still sits idle on its host. Recorded
 * 2027-01-01: a local Claude stage settled `fail` at 22:23:58Z and retry-stage
 * was refused three times until the seat killed the conversation by hand.
 *
 * The host is a real process, the registry row, the launch receipt, the
 * runtime journal, its socket and the stop are the production ones. Every
 * process here was started here; the state directory is the suite's own.
 */
const STARTED = "2027-01-01T22:21:51.815Z";
const REPORTED = "2027-01-01T22:22:40.889Z";
const FINISHED = "2027-01-01T22:23:57.000Z";
const SETTLED = "2027-01-01T22:23:58.565Z";
const RETRIED = "2027-01-01T22:24:05.000Z";
const STAGE = { id: "publish", kind: "run", role: { roleId: "architect" }, engine: "claude", model: "opus",
  access: "read-only", prompt: "Publish the prepared form", next: null };

const assistant = (at: string, content: unknown[], stop: "end_turn" | "tool_use") => ({ type: "assistant", timestamp: at,
  message: { role: "assistant", model: "claude-test", stop_reason: stop, content } });
const prompted = (at: string, text: string) => ({ type: "user", timestamp: at, message: { role: "user", content: text } });
const closing = assistant(FINISHED, [{ type: "text", text: "The form was not published." }], "end_turn");
const backgroundCommand = [
  assistant("2027-01-01T22:22:50.000Z", [{ type: "tool_use", id: "use-check", name: "Bash", input: { command: "check", run_in_background: true } }], "tool_use"),
  { type: "user", timestamp: "2027-01-01T22:22:50.020Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "use-check",
    content: "Command running in background with ID: bqx7task1. You will be notified when it completes." }] },
    toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bqx7task1" } }];

async function failedStageWithIdleHost(receiptState: "completed" | "path-pending" = "completed", records: unknown[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retry-host-"));
  const prior = { socket: process.env.LLV_RUNTIME_HOST_SOCKET, structured: process.env.LLV_STRUCTURED_HOSTS };
  const child = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
  const identity = captureProcessIdentity(child.pid);
  const registryFile = path.join(root, "registry.json");
  const registry = new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  const key = { engine: "claude" as const, sessionId: `00000000-0000-4000-8000-${"41".padStart(12, "0")}` };
  const transcript = path.join(root, `${key.sessionId}.jsonl`);
  const write = (...rows: unknown[]) => fs.appendFileSync(transcript, rows.map(row => JSON.stringify(row) + "\n").join(""));
  write(prompted(STARTED.replace("51.815", "52.000"), "Publish the prepared form"), ...records, closing);
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd: root, transport: "structured", accountId: null, expectedArtifactPath: transcript });
  if (begun.kind !== "created") throw new Error("fixture launch refused");
  const { launchId, conversationId } = begun.receipt;
  const row = { key, artifactPath: transcript, cwd: root, accountId: null, status: "idle" as const, host: null, structuredHostOperationId: launchId,
    structuredHost: { kind: "claude-broker" as const, endpoint: `stdio:${child.pid}`, process: identity, eventCursor: 1, protocolVersion: "test",
      writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 1, claimOwner: "structured-host:fixture", pendingAction: null };
  const settled = receiptState === "completed" ? registry.settleSpawn(launchId, row) : registry.stageStructuredSpawn(launchId, row);
  if (settled.kind !== "settled") throw new Error("fixture settlement refused");

  const journal = new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
  const publish = (turn: "idle" | "running") => {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: key, hostKind: "claude-broker", host: "hosted", turn, activeTurnId: turn === "running" ? "follow-up" : null,
      attentionIds: [], provenance: "structured", artifactPath: transcript, writerClaim: "structured-host:fixture:1",
      capabilities: { steer: true, structuredAttention: true } } });
    const current = registry.readOnlySnapshot().entries[`claude:${key.sessionId}`]!;
    registry.upsert({ ...current, status: turn === "running" ? "live" : "idle",
      structuredHost: { ...current.structuredHost!, activeTurnRef: turn === "running" ? "follow-up" : null } });
  };
  publish("idle");
  const host = new RuntimeHost(journal, undefined, undefined, true);
  const runtime = { unreadable: false };
  const kills: string[] = [];
  const socket = path.join(root, "runtime.sock");
  process.env.LLV_RUNTIME_HOST_SOCKET = socket;
  process.env.LLV_STRUCTURED_HOSTS = "1";
  const server = serveRuntimeHost(socket, { handle: async (request, options) => {
    if (runtime.unreadable && request.method === "session-read") return { id: request.id, ok: false, error: "session temporarily unreadable" };
    const command = request.method === "command" ? request.params?.command as { kind?: string; operationId?: string; onlyIfIdle?: unknown } : null;
    if (command?.kind === "kill") {
      // The retry never sends the operator's unconditional kill.
      expect(command.onlyIfIdle).toBeTruthy();
      kills.push(command.operationId!);
    }
    return host.handle(request, options);
  } });
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  await bindStructuredDeliveryQueue([], { registry, client: runtimeHostClient(), recover: async () => null });
  // The binding starts from an empty host map; the live host reports itself after it.
  publish("idle");

  const h = harness();
  await create(h.ports, [STAGE] as never);
  for (let tick = 0; tick < 2; tick += 1) await tickPipelines([], h.ports);
  await engineModule.drainStageActivations(h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  Object.assign(attempt, { state: "failed", launchId, conversationId, sessionId: key.sessionId, agentPath: transcript, paneId: null,
    startedAt: STARTED, completedAt: SETTLED, verdict: { status: "fail", findings: ["P1 — The form was not published."] }, error: "P1 — The form was not published.",
    report: { ...recoveryReport(REPORTED), verdict: { status: "fail", findings: ["P1 — The form was not published."] } } });
  Object.assign(lane, { state: "needs_decision", stateDetail: attempt.error });
  savePipelines([lane]);
  const firstSpawns = h.spawnInputs.length;

  // Each request reads through its own ports, as the route does. The fixture's
  // process is younger than the recorded times, so its start is given.
  const ports = (): PipelinePorts => ({ ...defaultPipelinePorts(), sourcePathAllowed: file => file === transcript, now: () => RETRIED,
    conversationHostLaunchedAt: () => Date.parse(STARTED),
    spawnAgent: async () => { throw new Error("retry-stage reserves the attempt; the controller starts it"); } });
  return {
    h, ports, registry, registryFile, transcript, write, publish, runtime, journal, kills, child, launchId, conversationId, lane,
    alive: () => processIdentityStatus(identity) === "alive",
    retry: (overrides: Partial<PipelinePorts> = {}) => rawPatchPipeline(lane.id,
      { action: "retry-stage", expectedStageId: "publish", expectedAttempt: 1 }, { ...ports(), ...overrides }),
    /** The controller passes that follow an accepted retry. */
    start: async () => {
      for (let tick = 0; tick < 3; tick += 1) await tickPipelines([], h.ports);
      await engineModule.drainStageActivations(h.ports);
      return h.spawnInputs.length - firstSpawns;
    },
    close: async () => {
      await bindStructuredDeliveryQueue([], { registry, client: null });
      await new Promise<void>(resolve => server.close(() => resolve()));
      journal.close();
      registry.close();
      setAgentRegistryForTests(null);
      for (const [name, value] of [["LLV_RUNTIME_HOST_SOCKET", prior.socket], ["LLV_STRUCTURED_HOSTS", prior.structured]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
type Seated = Awaited<ReturnType<typeof failedStageWithIdleHost>>;

/* Which receipt the launch left behind decides nothing here: a healthy launch
   ends `completed`, and one whose transcript bound first stays `path-pending`. */
for (const receiptState of ["completed", "path-pending"] as const) {
  test(`retry-stage ends the idle host of a settled failed attempt and starts one fresh attempt (${receiptState} receipt)`, async () => {
    const f = await failedStageWithIdleHost(receiptState);
    try {
      expect(f.registry.spawnReceipt(f.launchId)!.state).toBe(receiptState);
      expect(await f.ports().conversationHostProcess!(f.conversationId)).toMatchObject({ state: "alive", pid: f.child.pid });
      expect(await f.ports().stopOrphanedStageHost!(f.conversationId)).toEqual({ state: "not-orphaned" });
      expect(f.journal.readSession({ conversationId: f.conversationId })).toMatchObject({ host: "hosted", turn: "idle", retirementBlocked: false });

      const retried = await f.retry();
      expect(retried.error).toBeUndefined();
      expect(f.alive()).toBe(false);
      expect(f.kills).toHaveLength(1);
      expect(loadPipelines()[0]).toMatchObject({ state: "running", cursor: { stageId: "publish", state: "pending" } });
      expect(await f.start()).toBe(1);
      expect(loadPipelines()[0]!.runs[0]!.attempts).toMatchObject([{ n: 1, state: "failed", verdict: { status: "fail" } }, { n: 2, state: "running" }]);
    } finally { await f.close(); }
  }, 30_000);
}

for (const receiptState of ["completed", "path-pending"] as const) test(`a follow-up turn that ended after the settlement does not hold the retry (${receiptState} receipt)`, async () => {
  const f = await failedStageWithIdleHost(receiptState);
  try {
    f.write(prompted("2027-01-01T22:24:00.000Z", "Which key did you use?"),
      assistant("2027-01-01T22:24:02.000Z", [{ type: "text", text: "The prepared one." }], "end_turn"));
    expect((await f.retry()).error).toBeUndefined();
    expect(f.alive()).toBe(false);
    expect(await f.start()).toBe(1);
  } finally { await f.close(); }
}, 30_000);

const refusals: Array<{ name: string; records?: unknown[]; arrange?: (f: Seated) => Partial<PipelinePorts> | void; reason: string; next: string;
  settle?: (f: Seated) => void }> = [
  { name: "the host runs a turn", arrange: f => f.publish("running"), reason: "its agent runs a turn", next: "once the turn ends",
    settle: f => f.publish("idle") },
  { name: "the transcript holds an open turn the runtime has not shown yet",
    arrange: f => f.write(prompted("2027-01-01T22:24:03.000Z", "One more thing")), reason: "its agent runs a turn", next: "once the turn ends",
    settle: f => f.write(assistant("2027-01-01T22:24:04.000Z", [{ type: "text", text: "Done." }], "end_turn")) },
  { name: "background work of the turn is live", records: backgroundCommand, reason: "its agent waits for background task bqx7task1", next: "once that work ends",
    settle: f => f.write(prompted("2027-01-01T22:24:01.000Z", "<task-notification>\n<task-id>bqx7task1</task-id>\n<tool-use-id>use-check</tool-use-id>\n"
      + "<status>completed</status>\n<summary>Background command completed</summary>\n</task-notification>"),
    assistant("2027-01-01T22:24:02.000Z", [{ type: "text", text: "The check ended." }], "end_turn")) },
  { name: "a message to the agent is not settled", arrange: () => ({ conversationDeliveryOutstanding: () => true }),
    reason: "a message to its agent is not settled", next: "once that delivery settles", settle: () => {} },
  { name: "pending deliveries cannot be read", arrange: () => ({ conversationDeliveryOutstanding: undefined }),
    reason: "its pending deliveries could not be read", next: "use retry-stage again", settle: () => {} },
  { name: "the runtime holds queued work", arrange: f => { f.journal.executeOperation({ kind: "send", operationId: "queued-turn", idempotencyKey: "queued-turn",
    conversationId: f.conversationId, policy: "queue", text: "later work" }); }, reason: "queued or unsettled runtime operation", next: "use retry-stage again" },
  { name: "another lane's running attempt owns the host", arrange: () => {
    const [lane] = loadPipelines();
    const other = JSON.parse(JSON.stringify(lane).replaceAll(lane!.id, "feedface")) as NonNullable<typeof lane>;
    other.state = "running";
    Object.assign(other.runs[0]!.attempts[0]!, { state: "running", completedAt: null, verdict: null, report: undefined, error: null, launchId: "launch-other" });
    savePipelines([lane!, other]);
  }, reason: "another attempt, pipeline or publication holds that host", next: "once that owner has settled",
    settle: () => savePipelines(loadPipelines().filter(lane => lane.id !== "feedface")) },
  { name: "another settled attempt's launch started the host", arrange: () => {
    const [lane] = loadPipelines();
    const other = JSON.parse(JSON.stringify(lane).replaceAll(lane!.id, "feedface")) as NonNullable<typeof lane>;
    lane!.runs[0]!.attempts[0]!.launchId = "launch-earlier";
    savePipelines([lane!, other]);
  }, reason: "another attempt, pipeline or publication holds that host", next: "stop the agent first" },
  { name: "the transcript cannot be read", arrange: () => ({ sourcePathAllowed: () => false }), reason: "its transcript does not show a finished turn",
    next: "use retry-stage again", settle: () => {} },
  { name: "the runtime cannot read the session", arrange: f => { f.runtime.unreadable = true; }, reason: "was not proven idle", next: "use retry-stage again",
    settle: f => { f.runtime.unreadable = false; } },
  { name: "the process identity cannot be read", arrange: () => {
    const { conversationHostProcess } = defaultPipelinePorts({ liveness: { processIdentity: () => null } });
    return { conversationHostProcess };
  }, reason: "identity could not be read", next: "use retry-stage again", settle: () => {} },
];
for (const receiptState of ["completed", "path-pending"] as const) for (const refusal of refusals) test(`retry-stage stops nothing while ${refusal.name} (${receiptState} receipt)`, async () => {
  const f = await failedStageWithIdleHost(receiptState, refusal.records);
  try {
    const overrides = refusal.arrange?.(f) ?? {};
    const before = structuredClone(loadPipelines()[0]!);
    const refused = await f.retry(overrides);
    expect(refused).toMatchObject({ status: 409 });
    expect(refused.error).toContain("the failed attempt still has a live stage host: ");
    expect(refused.error).toContain(refusal.reason);
    expect(refused.error).toContain(refusal.next);
    expect(f.alive()).toBe(true);
    expect(f.kills).toEqual([]);
    expect(loadPipelines()[0]).toEqual(before);
    if (refusal.settle) {
      refusal.settle(f);
      expect((await f.retry()).error).toBeUndefined();
      expect(f.alive()).toBe(false);
      expect(await f.start()).toBe(1);
    }
  } finally { await f.close(); }
}, 30_000);

for (const receiptState of ["completed", "path-pending"] as const) test(`a conversation that moved to another transcript keeps its host (${receiptState} receipt)`, async () => {
  const f = await failedStageWithIdleHost(receiptState);
  try {
    const lane = loadPipelines()[0]!;
    const earlier = path.join(path.dirname(f.transcript), "earlier.jsonl");
    fs.copyFileSync(f.transcript, earlier);
    lane.runs[0]!.attempts[0]!.agentPath = earlier;
    savePipelines([lane]);
    const refused = await f.retry({ sourcePathAllowed: () => true });
    expect(refused.error).toContain("recorded host ownership changed");
    expect(f.alive()).toBe(true);
    expect(f.kills).toEqual([]);
  } finally { await f.close(); }
}, 30_000);

for (const receiptState of ["completed", "path-pending"] as const) test(`a process that dies between the stop and the fresh attempt leaves a lane the next retry-stage carries on (${receiptState} receipt)`, async () => {
  const f = await failedStageWithIdleHost(receiptState);
  try {
    // A separate controller process stops the host and dies before its commit.
    const script = `
      const { AgentRegistry, setAgentRegistryForTests } = await import("./src/lib/agent/registry.ts");
      setAgentRegistryForTests(new AgentRegistry(${JSON.stringify(f.registryFile)}, undefined, undefined, { sqliteMode: "off" }));
      const { defaultPipelinePorts, patchPipeline } = await import("./src/lib/pipelines/engine.ts");
      const result = await patchPipeline(${JSON.stringify(f.lane.id)}, { action: "retry-stage", expectedStageId: "publish", expectedAttempt: 1 },
        { ...defaultPipelinePorts(), sourcePathAllowed: () => true, now: () => ${JSON.stringify(RETRIED)},
          withRetryCut: async () => process.exit(42) });
      console.error(JSON.stringify(result.error ?? "accepted"));`;
    const controller = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([controller.exited, new Response(controller.stderr).text()]);
    expect({ code, stderr: code === 42 ? "" : stderr }).toEqual({ code: 42, stderr: "" });
    expect(f.alive()).toBe(false);
    expect(loadPipelines()[0]).toMatchObject({ state: "needs_decision", runs: [{ attempts: [{ n: 1, state: "failed" }] }] });

    expect((await f.retry()).error).toBeUndefined();
    expect(f.kills).toHaveLength(1);
    expect(await f.start()).toBe(1);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
  } finally { await f.close(); }
}, 60_000);
