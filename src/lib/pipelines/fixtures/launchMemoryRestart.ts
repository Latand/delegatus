export {};

if (process.env.LLV_TEST_LAUNCH_MEMORY_RESTART !== "1" || !process.env.LLV_STATE_DIR) {
  throw new Error("launch memory restart probe requires isolated test state");
}

const { defaultPipelinePorts, tickPipelines } = await import("../engine");
const { findPipelineRecord } = await import("../store");
const { registerPipelineTick } = await import("../controllerSignal");
registerPipelineTick(async () => {});

const id = process.argv[2]!;
const deadline = Date.parse(process.argv[3]!);
let now = deadline - 1;
let starts = 0;
const ports = defaultPipelinePorts();
ports.now = () => new Date(now).toISOString();
ports.launchMemoryShortage = () => 1664;
ports.structuredDeliveryPublication = () => "ready";
ports.cpuPressureHold = () => null;
ports.cpuAdmissionReconcile = () => {};
ports.cpuAdmissionSuspend = () => {};
ports.drainHold = () => null;
ports.worktreePresent = () => true;
ports.spawnAgent = async () => { starts++; throw new Error("launch crossed the memory hold"); };

await tickPipelines([], ports);
const lane = findPipelineRecord(id);
const beforeDeadline = { state: lane?.state, retryAfter: lane?.runs[0]?.attempts[0]?.launchMemoryWait?.retryAfter };
now = deadline;
await tickPipelines([], ports);
process.stdout.write(`${JSON.stringify({ beforeDeadline, starts })}\n`);
