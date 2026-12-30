/** A new controller process over a lane whose finished Codex Cloud turn waits
 * for an export slot: argv is lane, now, container checkout. It holds four
 * exports of its own for three passes, then lets them go for one more. */
export {};
if (process.env.LLV_CLOUD_RESTART_PROBE !== "1") throw new Error("test probe only");
const { findPipelineRecord } = await import("../store");
const { defaultPipelinePorts, tickPipelines } = await import("../engine");
const { registerPipelineTick } = await import("../controllerSignal");
const jobs = await import("../controllerJobs");
const { hostedContainer } = await import("./cloudContainer");
const [id, now, checkout] = process.argv.slice(2) as [string, string, string];
const accountId = findPipelineRecord(id)?.runs[0]?.attempts.at(-1)?.cloud?.accountId;
if (!accountId) throw new Error("cloud attempt missing after restart");
registerPipelineTick(async () => {});
const container = hostedContainer(checkout);
const ports = defaultPipelinePorts();
ports.now = () => now;
ports.allowedAccountIds = () => [accountId];
ports.accountExhausted = () => false;
ports.worktreePresent = () => true;
ports.cpuPressureHold = () => null;
ports.cpuAdmissionReconcile = () => {};
ports.cpuAdmissionSuspend = () => {};
ports.resolveProjectSpawn = () => ({ kind: "available", account: { engine: "codex", accountId,
  kind: "managed", home: checkout, transcriptRoot: checkout, env: { NODE_ENV: "test" } } });
// Counted at the client: the export and the final message list the turn too.
let polls = 0;
ports.cloudClient = { ...container.reads, supportsModel: () => true,
  poll: input => { polls++; return container.reads.poll!(input); },
  submit: async () => { throw new Error("a restart must never submit again"); },
  hasEnvironment: async () => { throw new Error("an admitted receipt must reuse its account"); } };
const held = Promise.withResolvers<void>();
for (let slot = 0; slot < jobs.PIPELINE_CONTROLLER_MAX_JOBS; slot++) {
  if (!jobs.startPipelineControllerJob(`held-export-${slot}`, () => held.promise, async () => "held", "cloud-export")) throw new Error("could not hold an export slot");
}
const pass = async () => {
  await tickPipelines([], ports);
  await jobs.waitForPipelineControllerJob(id, "settlement");
};
const calls = () => ({ polls, exports: container.calls.exports });
for (let i = 0; i < 3; i++) await pass();
const whileHeld = calls();
held.resolve();
await jobs.settlePipelineControllerJobs();
await pass();
await jobs.settlePipelineControllerJobs();
process.stdout.write(JSON.stringify({ whileHeld, released: calls() }));
