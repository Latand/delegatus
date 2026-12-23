import { BUILD_ONLY, create, Database, expect, harness, loadPipelines, path, patchPipeline, pipelineIdentity, savePipelines, test, tickPipelines } from "./engine.fixture";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { tickPipelinesController } from "./controllerPass";

/** Controller passes from the resume until the current stage leaves its
 * committing state. The clock stands still, so none of them waits for a
 * deadline. `observations` passes run while the lane is paused; sixteen show
 * it and its neighbours whole. */
async function passesAfterResume(observations: number): Promise<number> {
  const h = harness();
  await create(h.ports, BUILD_ONLY as never, { publication: "internal" });
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const now = h.ports.now();
  h.ports.now = () => now;
  const lane = loadPipelines()[0]!;
  const current = lane.runs[0]!.attempts[0]!;
  const history = Array.from({ length: 33 }, (_, index) => ({ ...structuredClone(current), n: index + 1, historical: true,
    state: "running" as const, verdict: null, accounting: { ...current.accounting!, repeatReason: index ? "unknown" as const : null },
    conversationId: `historical-${index}`, agentPath: `/codex/history-${index}.jsonl`, launchId: null, paneId: null }));
  Object.assign(current, { n: 34, state: "committing", verdict: { status: "pass" } });
  current.accounting!.repeatReason = "unknown";
  Object.assign(lane, { state: "paused", pausedState: "running" });
  lane.cursor!.state = "committing";
  lane.runs[0]!.attempts = [...history, current];
  // Parked neighbours share the walk with the lane.
  const peers = Array.from({ length: 8 }, (_, index) => {
    const peer = structuredClone(lane);
    peer.id = `parked-peer-${index}`;
    Object.assign(peer, pipelineIdentity(peer.id, peer.task, peer.repoDir), { cursor: null, delivery: undefined });
    peer.runs = peer.runs.map(run => ({ ...run, attempts: [] }));
    return peer;
  });
  savePipelines([...peers, lane]);
  // Every case starts the walks from the top, whatever ran before it.
  const walks = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    walks.exec(`UPDATE pipeline_tick_cursor SET row_order=-1,row_key='';
      UPDATE pipeline_tick_priority_cursor SET due_at=CASE kind WHEN 'due' THEN -1 ELSE 0 END,row_order=-1,row_key=''`);
  } finally { walks.close(); }
  const observed = new Set<string>();
  h.ports.durableTurnEvidence = async (_engine, pathname) => { observed.add(pathname); return null; };
  const stage = () => loadPipelines().find(row => row.id === lane.id)!.runs[0]!.attempts.at(-1)!;
  for (let pass = 0; pass < observations; pass++) await tickPipelinesController([], h.ports);
  expect(stage()).toMatchObject({ n: 34, state: "committing" });
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    const work = db.query<{ dirty: number; due_at: number }, [string]>("SELECT dirty,due_at FROM pipeline_tick_work WHERE row_key=?").get(lane.id)!;
    if (observations === 16) {
      expect(observed.size).toBe(33);
      expect(work.dirty).toBe(0);
      expect(work.due_at).toBeGreaterThan(Date.parse(now));
    } else expect(work.dirty).toBe(1);
  } finally { db.close(); }
  expect((await patchPipeline(lane.id, { action: "resume" }, h.ports)).error).toBeUndefined();
  let passes = 0;
  while (stage().state === "committing" && passes < 40) {
    passes++;
    await tickPipelinesController([], h.ports);
    await settlePipelineControllerJobs();
  }
  return passes;
}

// Main a9d72cb267, which never rested a parked lane, needs the same passes.
// Before the first pass the eight neighbours are as new as the lane, and the
// walk gives each its turn; every pass before the resume shortens that.
test.each([[16, 1], [1, 2], [0, 3]])("a paused lane with more than sixteen old attempts, resumed after %i passes, moves its stage in pass %i", async (observations, passes) => {
  expect(await passesAfterResume(observations)).toBe(passes);
});
