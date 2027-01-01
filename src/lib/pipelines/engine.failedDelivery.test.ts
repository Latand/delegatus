import { afterEach, expect, test } from "bun:test";
import { cleanupRoleMemoryDispatch, fixture } from "./engine.roleMemoryDispatch.fixture";
import { defaultPipelinePorts, fs, loadPipelines, patchPipeline, recoveryReport, savePipelines, tickPipelines } from "./engine.fixture";
import { RoleMemoryChanged } from "@/lib/memory/privacy";
import { SEND_LOST_REASON, type SendReceipt } from "@/lib/runtime/sendSettlement";

afterEach(cleanupRoleMemoryDispatch);

async function failedDelivery(name: string, engine: "codex" | "claude", memory: boolean, critic = false) {
  const f = await fixture(name, undefined, engine, critic);
  const entry = f.stage();
  const id = f.launches[0]!;
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  const error = memory ? new RoleMemoryChanged().message : "delivery failed during launch";
  // Publication returns the admission lease separately from the native
  // writer claim. Keep it in one case to exercise that independent fence.
  const owner = f.registry.spawnReceipt(id)?.admissionOwner;
  if (name !== "admission" && owner) expect(f.registry.releaseStructuredSpawnAdmissionOwner(id, owner).released).toBeTrue();
  f.registry.failSpawn(id, error);
  lane.state = "needs_decision";
  attempt.state = "needs_decision";
  lane.stateDetail = attempt.error = error;
  if (!memory) delete attempt.roleMemoryDispatchWait;
  savePipelines([lane]);
  const delivery: SendReceipt = { operationId: `spawn_message_${id}`, kind: "send", conversationId: attempt.conversationId!,
    state: "failed", duplicateRisk: true, reason: error, evidence: "delivery-record", resend: "verify-first",
    clientMessageId: null, acceptedAt: attempt.startedAt, settledAt: f.h.ports.now() };
  const ports = f.h.ports;
  ports.firstMessageDelivery = launch => launch === id ? delivery : null;
  ports.conversationDeliveryOutstanding = () => false;
  ports.conversationHostProcess = async () => ({ state: "gone", pid: null });
  ports.stageHostTreeStillRunning = () => null;
  ports.withRetryRegistryWriter = f.production.withRetryRegistryWriter;
  ports.spawnAgent = f.normalSpawn;
  const retry = () => patchPipeline(lane.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, ports);
  return { ...f, lane, entry, ports, retry, delivery };
}

for (const memory of [false, true]) for (const role of ["codex", "claude", "critic"] as const) {
  test(`retry releases a failed first send without a transcript once for ${role}, memory change=${memory}`, async () => {
    const f = await failedDelivery(`missing-${role}-${memory}`, role === "codex" ? "codex" : "claude", memory, role === "critic");
    expect(fs.existsSync(f.entry.artifactPath)).toBeFalse();
    expect((await f.retry()).error).toBeUndefined();
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
    expect((await f.retry()).status).toBe(409);
    for (let n = 0; n < 3; n++) await tickPipelines([], f.ports);
    expect(f.replacements).toHaveLength(1);
    expect(loadPipelines()[0]!.runs[0]!.attempts[1]).toMatchObject({ n: 2, launchId: f.replacements[0] });
  });
}

test.each(["admission", "file", "link", "late-file", "late-delivery", "foreign", "unknown", "survivor", "writer", "delivered"] as const)(
  "a failed delivery keeps the original launch on %s", async mode => {
    const f = await failedDelivery(mode, "codex", false);
    const file = f.entry.artifactPath;
    if (mode === "file") fs.mkdirSync(file);
    if (mode === "link") fs.symlinkSync("absent", file);
    if (mode === "foreign") f.delivery.conversationId = "conversation_other";
    if (mode === "unknown") f.ports.conversationHostProcess = async () => ({ state: "unknown", pid: null });
    if (mode === "delivered") f.delivery.state = "delivered";
    const writer = f.ports.withRetryRegistryWriter!;
    f.ports.withRetryRegistryWriter = (...args) => {
      if (mode === "late-file") fs.writeFileSync(file, "incomplete");
      if (mode === "late-delivery") f.delivery.state = "delivered";
      if (mode === "survivor") f.ports.stageHostTreeStillRunning = () => "tool still running";
      if (mode === "writer") f.registry.upsert({ ...f.entry, claimOwner: "new-writer", claimEpoch: 2 });
      return writer(...args);
    };
    expect((await f.retry()).status).toBe(409);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
    expect(f.attempt().launchId).toBe(f.launches[0]!);
  });

test.each([false, true])("a settled failed launch uses the owning agent's report, memory change=%s", async memory => {
  const f = await failedDelivery(`report-${memory}`, "claude", memory);
  const attempt = f.lane.runs[0]!.attempts[0]!;
  attempt.report = { ...recoveryReport(f.ports.now()), actor: { kind: "agent", role: "builder", conversationId: attempt.conversationId! } };
  savePipelines([f.lane]);
  const gone = f.ports.conversationHostProcess;
  f.ports.conversationAgentActive = async () => true;
  f.ports.conversationHostProcess = async () => ({ state: "alive", pid: process.pid });
  await tickPipelines([], f.ports);
  expect(f.attempt().verdict).toBeFalsy();
  f.ports.conversationAgentActive = async () => false;
  f.ports.conversationHostProcess = gone;
  await tickPipelines([], f.ports);
  expect(f.attempt().verdict?.status).toBe("pass");
  expect(f.attempt().roleMemoryDispatchWait).toBeUndefined();
  expect(f.replacements).toHaveLength(0);
});

test("a report held by running background work keeps its launch wait until that work ends", async () => {
  const f = await failedDelivery("report-held", "claude", true);
  const attempt = f.lane.runs[0]!.attempts[0]!;
  const at = f.ports.now(), until = new Date(Date.parse(at) + 3_600_000).toISOString();
  attempt.report = { ...recoveryReport(at), actor: { kind: "agent", role: "builder", conversationId: attempt.conversationId! } };
  attempt.backgroundWait = { openedAt: at, since: at, until, silentSince: null, tasks: [{ id: "task_build", kind: "command" }] };
  const wait = attempt.roleMemoryDispatchWait!;
  expect(wait.launchId).toBe(f.launches[0]!);
  savePipelines([f.lane]);
  f.ports.conversationAgentActive = async () => false;
  let running = new Map([["task_build", process.pid]]);
  f.ports.conversationBackgroundCommands = () => running;
  await tickPipelines([], f.ports);
  expect(f.attempt().verdict).toBeFalsy();
  expect(f.attempt().roleMemoryDispatchWait).toEqual(wait);
  running = new Map();
  await tickPipelines([], f.ports);
  expect(f.attempt().verdict?.status).toBe("pass");
  expect(f.attempt().roleMemoryDispatchWait).toBeUndefined();
  expect(f.replacements).toHaveLength(0);
});

test("a failed delivery during an active memory wait releases to a new attempt", async () => {
  const f = await failedDelivery("still-waiting", "codex", true);
  f.lane.state = "running";
  f.lane.runs[0]!.attempts[0]!.state = "spawning";
  f.delivery.duplicateRisk = false;
  savePipelines([f.lane]);
  expect((await f.retry()).error).toBeUndefined();
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
  expect(f.attempt().state).toBe("failed");
});

test("the recorded host incarnation must exit before retry can release the missing file", async () => {
  const { ownedIdleChild } = await import("./engine.roleMemoryDispatch.fixture");
  const { captureProcessIdentity } = await import("@/lib/processIdentity");
  const f = await failedDelivery("exit", "codex", false);
  const child = await ownedIdleChild();
  f.registry.upsert({ ...f.entry, hostExitProcess: captureProcessIdentity(child.pid) });
  f.ports.conversationHostProcess = f.production.conversationHostProcess;
  expect((await f.retry()).status).toBe(409);
  child.stdin.end();
  await child.exited;
  expect((await f.retry()).error).toBeUndefined();
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
});

/** The registry's own rows for a first send that failed unverified. */
function recordedFirstSend(f: Awaited<ReturnType<typeof failedDelivery>>) {
  const id = f.launches[0]!;
  const operationId = `spawn_message_${id}`;
  const conversationId = f.registry.spawnReceipt(id)!.conversationId;
  const held = f.registry.holdDelivery(conversationId, "Build safely", null, "text", [], null, { operationId });
  expect(f.registry.beginDeliveryAttempt(held.id, held.generationId!)?.attempts).toBe(1);
  f.registry.recordDeliveryOutcome(held.id, "failed", "delivery failed during launch", "unverified");
  f.ports.firstMessageDelivery = launch => defaultPipelinePorts().firstMessageDelivery!(launch);
  return operationId;
}

test.each(["outstanding", "admitted during the proof"] as const)("a retried first send keeps its launch until the retry settles (%s)", async mode => {
  const f = await failedDelivery(`retry-child-${mode.length}`, "codex", false);
  const original = recordedFirstSend(f);
  const child = "op_first_message_retry";
  const admit = () => expect(f.registry.recordDeliveryRetryAttempt(original, child)).toBeTrue();
  const writer = f.ports.withRetryRegistryWriter!;
  if (mode === "outstanding") admit();
  else {
    let pending = true;
    f.ports.withRetryRegistryWriter = (...args) => { if (pending) { pending = false; admit(); } return writer(...args); };
  }
  expect((await f.retry()).status).toBe(409);
  expect((await f.retry()).status).toBe(409);
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  expect(f.replacements).toHaveLength(0);
  f.registry.settleDeliveryRetryAttempt(child, "failed", SEND_LOST_REASON, "lost");
  expect((await f.retry()).error).toBeUndefined();
  for (let n = 0; n < 3; n++) await tickPipelines([], f.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
  expect(f.replacements).toHaveLength(1);
});

test("a retry that delivered the first message keeps its launch", async () => {
  const f = await failedDelivery("retry-child-delivered", "codex", false);
  const original = recordedFirstSend(f);
  expect(f.registry.recordDeliveryRetryAttempt(original, "op_retry_one")).toBeTrue();
  f.registry.settleDeliveryRetryAttempt("op_retry_one", "failed", SEND_LOST_REASON, "lost");
  // The second retry names the first one, so only the chain leads to it.
  expect(f.registry.recordDeliveryRetryAttempt("op_retry_one", "op_retry_two")).toBeTrue();
  f.registry.settleDeliveryRetryAttempt("op_retry_two", "delivered", null, "delivered");
  expect(f.ports.firstMessageDelivery!(f.launches[0]!)).toMatchObject({ operationId: "op_retry_two", state: "delivered" });
  expect((await f.retry()).status).toBe(409);
  expect(f.replacements).toHaveLength(0);
});

test.each(["absent", "foreign claim", "unretired", "existing file", "survivor", "late file", "late claim"] as const)(
  "a memory-retired launch followed by a failed first send releases once (%s)", async mode => {
    const f = await fixture(`retired-${mode.replace(" ", "-")}`);
    const first = f.stage();
    const [a] = f.launches as [string];
    // A real spawn returns its admission lease before the failure settles.
    const release = (id: string) => {
      const owner = f.registry.spawnReceipt(id)?.admissionOwner;
      if (owner) expect(f.registry.releaseStructuredSpawnAdmissionOwner(id, owner).released).toBeTrue();
    };
    release(a);
    f.registry.failSpawn(a, new RoleMemoryChanged().message);
    let second: ReturnType<typeof f.stage> | undefined;
    f.h.ports.spawnAgent = async (input, onReserved) => {
      const begun = f.registry.beginSpawnRequest({ engine: input.role.engine, cwd: input.cwd,
        transport: "structured", clientAttemptId: input.clientAttemptId, launchProfile: { title: input.title } });
      f.launches.push(begun.receipt.launchId);
      await onReserved(begun.receipt);
      second = f.stage("unhosted", begun.receipt.launchId);
      release(begun.receipt.launchId);
      f.registry.failSpawn(begun.receipt.launchId, "delivery failed during launch");
      throw new Error("delivery failed during launch");
    };
    for (let n = 0; n < 6 && !second; n++) { f.h.advanceWallClock(1_000); await tickPipelines([], f.h.ports); }
    const b = f.launches[1]!;
    const lane = loadPipelines()[0]!;
    const attempt = lane.runs[0]!.attempts[0]!;
    expect(attempt).toMatchObject({ launchId: b, retiredLaunches: [{ launchId: a }] });
    const claimId = `${lane.id}:plan:${a}`;
    expect(f.registry.spawnReceipt(a)?.retryClaim?.claimId).toBe(claimId);
    lane.state = attempt.state = "needs_decision";
    lane.stateDetail = attempt.error = "delivery failed during launch";
    if (mode === "unretired") delete attempt.retiredLaunches;
    savePipelines([lane]);
    const ports = f.h.ports;
    const receiptOf = ports.spawnReceipt;
    let foreign = mode === "foreign claim";
    ports.spawnReceipt = id => { const receipt = receiptOf(id); return id === a && foreign && receipt ? { ...receipt, retryClaimId: "foreign-recovery" } : receipt; };
    const settledAt = ports.now();
    ports.firstMessageDelivery = id => id !== b ? null : { operationId: `spawn_message_${b}`, kind: "send", conversationId: attempt.conversationId!,
      state: "failed", duplicateRisk: true, reason: "delivery failed during launch", evidence: "delivery-record", resend: "verify-first",
      clientMessageId: null, acceptedAt: attempt.startedAt, settledAt };
    ports.conversationDeliveryOutstanding = () => false;
    ports.conversationHostProcess = async () => ({ state: "gone", pid: null });
    ports.stageHostTreeStillRunning = ids => mode === "survivor" && ids.includes(f.registry.spawnReceipt(a)!.conversationId) ? "tool still running" : null;
    ports.withRetryRegistryWriter = (...args) => {
      if (mode === "late file") fs.writeFileSync(first.artifactPath, "incomplete");
      if (mode === "late claim") foreign = true;
      return f.production.withRetryRegistryWriter!(...args);
    };
    ports.spawnAgent = f.normalSpawn;
    if (mode === "existing file") fs.writeFileSync(first.artifactPath, "incomplete");
    const retry = () => patchPipeline(lane.id, { action: "retry-stage", expectedStageId: "plan", expectedAttempt: 1 }, ports);
    const result = await retry();
    if (mode !== "absent") {
      expect(result.status).toBe(409);
      expect(result.error).toContain(mode.startsWith("late") ? "changed before the retry committed"
        : mode === "survivor" ? "is still running" : `the transcript of launch ${a}`);
      expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
      return;
    }
    expect(result.error).toBeUndefined();
    expect((await retry()).status).toBe(409);
    for (let n = 0; n < 3; n++) await tickPipelines([], ports);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
    expect(f.replacements).toHaveLength(1);
  });
