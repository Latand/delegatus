import { afterEach, expect, test } from "bun:test";
import { cleanupRoleMemoryDispatch, fixture } from "./engine.roleMemoryDispatch.fixture";
import { fs, loadPipelines, patchPipeline, recoveryReport, savePipelines, tickPipelines } from "./engine.fixture";
import { RoleMemoryChanged } from "@/lib/memory/privacy";
import type { SendReceipt } from "@/lib/runtime/sendSettlement";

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
  f.ports.conversationAgentActive = async () => true;
  await tickPipelines([], f.ports);
  expect(f.attempt().verdict).toBeFalsy();
  f.ports.conversationAgentActive = async () => false;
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
