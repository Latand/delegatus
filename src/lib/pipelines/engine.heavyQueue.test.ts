import { closeAndDrain, create, expect, harness, loadPipelines, patchPipeline, test, tickPipelines } from "./engine.fixture";
import type { HeavyQueuePort } from "@/lib/runtime/heavyQueue";
import { currentHeavyQueue, stageChipState } from "./stageChip";

/* The controller's side of the machine's heavy check queue (the port reads
   /proc/locks; heavyQueue.test.ts drives that against real flock waiters).
   Here the port is a recorded double, so each case controls what the queue
   holds and sees every stop the engine asks for. */
function queueDouble(h: ReturnType<typeof harness>) {
  const state = { queued: new Map<string, number>() as ReadonlyMap<string, number>, fail: false, stops: [] as string[] };
  const port: HeavyQueuePort = {
    observe: async () => {
      if (state.fail) throw new Error("proc locks unreadable");
      return state.queued;
    },
    stop: async (conversationId) => {
      state.stops.push(conversationId);
      return { stopped: state.queued.has(conversationId) ? 1 : 0, refused: 0 };
    },
  };
  h.ports.heavyQueue = port;
  return state;
}

async function runningLane(h: ReturnType<typeof harness>) {
  const lane = await create(h.ports, [{ id: "build", kind: "run", prompt: "build", next: null }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const read = () => loadPipelines().find((pipeline) => pipeline.id === lane.id)!;
  const attempt = () => read().runs[0]!.attempts.at(-1)!;
  expect(attempt().state).toBe("running");
  expect(attempt().conversationId).toBe("conversation_stage_1");
  return { lane, read, attempt };
}

test("a running stage is recorded in the heavy queue with its runs ahead, and the record follows the queue", async () => {
  const h = harness();
  const queue = queueDouble(h);
  const { read, attempt } = await runningLane(h);
  expect(attempt().heavyQueue).toBeUndefined();

  // Another stage's run in the queue is not this stage's wait.
  queue.queued = new Map([["conversation_other", 0]]);
  await tickPipelines([], h.ports);
  expect(attempt().heavyQueue).toBeUndefined();
  expect(currentHeavyQueue(read())).toBeNull();

  queue.queued = new Map([["conversation_stage_1", 3]]);
  await tickPipelines([], h.ports);
  const first = attempt().heavyQueue!;
  expect(first).toMatchObject({ conversationId: "conversation_stage_1", ahead: 3 });
  expect(Number.isFinite(Date.parse(first.since))).toBe(true);
  // The stored record reads back through the store and drives the board.
  expect(currentHeavyQueue(read())).toEqual(first);
  expect(stageChipState(read(), read().stages[0]!)).toBe("pending");

  queue.queued = new Map([["conversation_stage_1", 1]]);
  await tickPipelines([], h.ports);
  expect(attempt().heavyQueue).toEqual({ ...first, ahead: 1 });

  queue.queued = new Map();
  await tickPipelines([], h.ports);
  expect(attempt().heavyQueue).toBeUndefined();
  expect(stageChipState(read(), read().stages[0]!)).toBe("running");

  // An unreadable queue is no evidence of a wait.
  queue.queued = new Map([["conversation_stage_1", 2]]);
  await tickPipelines([], h.ports);
  expect(attempt().heavyQueue?.ahead).toBe(2);
  queue.fail = true;
  await tickPipelines([], h.ports);
  expect(attempt().heavyQueue).toBeUndefined();
});

test("pausing a lane whose stage ended its turn still stops that stage's queued runs", async () => {
  const h = harness();
  const queue = queueDouble(h);
  const { lane, read, attempt } = await runningLane(h);
  queue.queued = new Map([["conversation_stage_1", 4], ["conversation_other", 1]]);
  await tickPipelines([], h.ports);
  expect(attempt().heavyQueue?.ahead).toBe(4);
  // The agent's turn is over: pause asks no host to stop, yet the queued run
  // it left behind must not keep a queue place.
  h.ports.conversationAgentActive = async () => false;
  h.ports.paneAgentAlive = async () => false;
  const paused = await patchPipeline(lane.id, { action: "pause", reason: "queue incident fixture" }, h.ports);
  expect(paused.error).toBeUndefined();
  expect(read().state).toBe("paused");
  expect(h.calls.filter((call) => call.startsWith("stop-host:"))).toEqual([]);
  expect(queue.stops).toEqual(["conversation_stage_1"]);
  expect(attempt().heavyQueue).toBeUndefined();
  expect(currentHeavyQueue(read())).toBeNull();
});

test("pausing a working stage stops its host and its queued runs", async () => {
  const h = harness();
  const queue = queueDouble(h);
  const { lane, read } = await runningLane(h);
  queue.queued = new Map([["conversation_stage_1", 2]]);
  await tickPipelines([], h.ports);
  h.ports.conversationAgentActive = async () => true;
  expect((await patchPipeline(lane.id, { action: "pause", reason: "queue incident fixture" }, h.ports)).error).toBeUndefined();
  expect(read().state).toBe("paused");
  expect(h.calls.some((call) => call.startsWith("stop-host:build:1:conversation_stage_1"))).toBe(true);
  expect(new Set(queue.stops)).toEqual(new Set(["conversation_stage_1"]));
});

test("closing a lane stops its stage's queued runs and records what it stopped", async () => {
  const h = harness();
  const queue = queueDouble(h);
  const { lane } = await runningLane(h);
  queue.queued = new Map([["conversation_stage_1", 5]]);
  const closed = await closeAndDrain(lane.id, { action: "close" }, h.ports);
  expect(closed.error).toBeUndefined();
  expect(queue.stops).toContain("conversation_stage_1");
  expect(queue.stops.every((id) => id === "conversation_stage_1")).toBe(true);
  expect(closed.close?.notes.some((note) => note.conversationId === "conversation_stage_1"
    && note.detail === "stopped 1 queued heavy check(s)")).toBe(true);
});
