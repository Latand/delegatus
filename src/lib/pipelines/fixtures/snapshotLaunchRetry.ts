/** A fresh Viewer process reading the retry checkpoint from the same database. */
import { defaultPipelinePorts } from "../engine";
import { loadPipelines } from "../store";
import { agentRegistry } from "@/lib/agent/registry";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { registerPipelineTick } from "../controllerSignal";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";

if (!process.env.LLV_STATE_DIR || process.env.LLV_VIEWER_CONTROL_URL !== "http://127.0.0.1:1") {
  throw new Error("snapshot retry fixture requires isolated state and a closed control URL");
}
registerPipelineTick(async () => {});
const ports = defaultPipelinePorts();
const mode = process.argv[2];
ports.scheduleTick = () => {};
ports.drainHold = () => null;
ports.cpuPressureHold = () => null;
ports.cpuAdmissionReconcile = async () => {};
ports.structuredDeliveryPublication = () => "ready";
ports.engineReadiness = () => "connected";
let interrupted = false;
ports.worktreePresent = () => {
  if (mode === "prepare" && !interrupted && loadPipelines()[0]?.runs[0]?.attempts[0]?.activation?.owner) {
    interrupted = true;
    throw new StateSnapshotChangedError();
  }
  return true;
};
ports.roleLookup = () => null;
ports.exec = async (_command, args) => ({ code: 0, stderr: "", stdout: args[0] === "rev-parse" ? `${"a".repeat(40)}\n` : "" });
const { tickPipelinesController } = await import("../controllerPass");
const { settlePipelineControllerJobs } = await import("../controllerJobs");
const { SpawnAdmissionSnapshotRefused } = await import("../controllerSnapshot");
ports.now = () => mode === "crash" ? "2026-11-01T00:00:00.000Z" : "2026-11-01T01:00:00.000Z";
let dispatches = 0;
const requests: string[] = [];
ports.spawnAgent = async (input, onReserved) => {
  requests.push(input.clientAttemptId);
  if (mode === "refuse") throw new SpawnAdmissionSnapshotRefused();
  const begun = beginLegacySpawnFixture(agentRegistry(), { engine: input.role.engine, cwd: input.cwd,
    transport: "structured", clientAttemptId: input.clientAttemptId, memberships: [input.membership] });
  if (begun.kind !== "created") throw new Error("fixture reservation was refused");
  const { launchId, conversationId, accountId } = begun.receipt;
  await onReserved({ launchId, conversationId, accountId });
  if (mode === "crash" || mode === "reserved") {
    const failure = await agentRegistry().failStructuredSpawnOffLoop(launchId, "stage snapshot changed before dispatch",
      { snapshotRefusedBeforeDispatch: true, announce: false });
    if (!failure.claimed || !failure.receipt?.snapshotRefusedBeforeDispatch) throw new Error("missing durable refusal");
    if (mode === "crash") process.exit(86);
    throw new StateSnapshotChangedError();
  }
  dispatches++;
  return { launchId, conversationId, sessionId: null, "transcript": null, paneId: null };
};
for (let pass = 0; pass < 6 && !requests.length && !interrupted; pass++) {
  await tickPipelinesController([], ports);
  await settlePipelineControllerJobs();
}
const lane = loadPipelines()[0]!;
await (await import("@/lib/links/taskPageWorker")).shutdownTaskPageWorker();
console.log(JSON.stringify({ dispatches, requests, state: lane.state, detail: lane.stateDetail,
  attempt: lane.runs[0]!.attempts[0] }));
process.exit(0);
