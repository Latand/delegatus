import { BUILD_ONLY, create, Database, exhaustVerdictRecovery, expect, fs, harness, LIMITED_ACCOUNT, loadPipelines, parkedAccountCases, parkedAccountHarness, PASS_TEXT, path, patchPipeline, pipelineIdentity, runningStructuredStage, savePipelines, SPARE_ACCOUNT, test, tickPipelines } from "./engine.fixture";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { tickPipelinesController } from "./controllerPass";
import { acquirePublicationFileLock, releasePublicationFileLock } from "./git";
import { pipelineArtifactsDir } from "./store";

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

type Ports = ReturnType<typeof harness>["ports"];

/** Controller passes 31 s apart, one second past the ordinary walk's interval. */
async function walk(ports: Ports, advance: (ms: number) => void, passes: number): Promise<void> {
  for (let pass = 0; pass < passes; pass++) {
    advance(31_000);
    await tickPipelinesController([], ports);
    await settlePipelineControllerJobs();
  }
}

function manualClock(ports: Ports): (ms: number) => void {
  let now = Date.parse(ports.now());
  ports.now = () => new Date(now).toISOString();
  return ms => { now += ms; };
}

async function decisionParked() {
  const h = harness();
  h.ports.scheduleTick = () => {};
  await runningStructuredStage(h);
  h.setConversationActive(false);
  const advance = manualClock(h.ports);
  const lane = loadPipelines()[0]!, attempt = lane.runs[0]!.attempts[0]!;
  Object.assign(lane, { state: "needs_decision", stateDetail: "waiting for a decision" });
  Object.assign(attempt, { state: "needs_decision", error: "waiting for a decision", completedAt: h.ports.now(),
    verdict: { status: "needs_decision", findings: [] } });
  savePipelines([lane]);
  return { h, advance, id: lane.id };
}

test.each(parkedAccountCases.flatMap(item => (["addition", "login", "capacity"] as const).map(event => ({ ...item, event }))))
("a parked $engine $kind lane leaves its park in the next pass after an account's $event", async ({ engine, kind, event }) => {
  const f = await parkedAccountHarness(engine, kind);
  f.h.ports.scheduleTick = () => {};
  if (event !== "addition") f.allow([LIMITED_ACCOUNT, SPARE_ACCOUNT]);
  if (event === "login") f.accounts[1]!.authPresent = false;
  if (event === "capacity") f.observations.push({ ...f.observations[0]!, accountId: SPARE_ACCOUNT, authenticated: true });
  await walk(f.h.ports, f.advance, 6);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  if (event === "addition") f.allow([LIMITED_ACCOUNT, SPARE_ACCOUNT]);
  if (event === "login") f.accounts[1]!.authPresent = true;
  if (event === "capacity") {
    const spare = f.observations[1]!;
    f.observations[1] = { ...spare, observedAt: f.h.ports.now(), authCheckedAt: f.h.ports.now(),
      limits: { ...spare.limits!, session: { ...spare.limits!.session!, usedPercent: 25 }, capturedAt: f.now() } };
  }
  await walk(f.h.ports, f.advance, 1);
  expect(loadPipelines()[0]!.state).toBe("running");
});

test("a verdict that arrives after its recovery was exhausted settles in the next pass", async () => {
  const h = harness();
  h.ports.scheduleTick = () => {};
  await runningStructuredStage(h);
  h.setConversationActive(false);
  h.durableTurns.set("/codex/stage-1.jsonl", { turn: "terminal", message: { text: "No fenced verdict was produced.", ts: 5_000_000 } });
  await tickPipelines([], h.ports);
  await exhaustVerdictRecovery(h);
  const advance = manualClock(h.ports);
  await walk(h.ports, advance, 4);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  h.durableTurns.set("/codex/stage-1.jsonl", { turn: "terminal", message: { text: PASS_TEXT, ts: 5_100_000 } });
  await walk(h.ports, advance, 1);
  expect(loadPipelines()[0]!.state).toBe("running");
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.status).toBe("pass");
});

test("an answered decision that met a held lock settles in the next pass after the lock is free", async () => {
  const { h, advance, id } = await decisionParked();
  await walk(h.ports, advance, 4);
  const lock = path.join(pipelineArtifactsDir(id), "remote-action.lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const held = (await acquirePublicationFileLock(lock))!;
  try {
    expect((await patchPipeline(id, { action: "skip-stage" }, h.ports)).error).toBeUndefined();
    await walk(h.ports, advance, 1);
    expect(loadPipelines()[0]!.remoteAction?.state).toBe("pending");
  } finally { releasePublicationFileLock(held); }
  await walk(h.ports, advance, 1);
  expect(loadPipelines()[0]!.remoteAction).toMatchObject({ state: "settled" });
  expect(loadPipelines()[0]!.remoteAction!.error).toBeUndefined();
});

test("a needs_decision lane with no event to wait for rests", async () => {
  const { h, advance, id } = await decisionParked();
  h.ports.stageHostResident = async () => false;
  await walk(h.ports, advance, 4);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    expect(db.query("SELECT parked,dirty FROM pipeline_tick_work WHERE row_key=?").get(id)).toEqual({ parked: 1, dirty: 0 });
  } finally { db.close(); }
});
