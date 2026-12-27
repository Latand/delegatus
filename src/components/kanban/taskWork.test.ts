import { expect, test } from "bun:test";

import type { NeedReason } from "@/components/attention/needReason";

import { ago, lane, longLane, member, WORK_NOW, workCard, workWords } from "./taskWork.fixture";
import { cardFace } from "./cardFace";
import { closedWork, clockOf, lengthText, nowLine, spokenTalk, talkDays, talkOrder, talkPlace, taskWork, type Talk } from "./taskWork";

const words = workWords();
const plain = (text: string | null) => (text ?? "").replace(/\u00a0/g, " ");
const names = (talks: readonly Talk[]) => talks.map((talk) => [talk.role, talk.round].filter(Boolean).join(" "));
const PLAN = lane("plan", ["plan", "design", "critic", "build", "review", "verify"], [
  { stage: "plan", from: 165, to: 156, result: "Each payment rounds up" },
  { stage: "design", from: 153, to: 122 },
  { stage: "critic", from: 120, to: 113, state: "failed", verdict: "fail", result: "Dates run into amounts" },
  { stage: "design", from: 111, to: 89, activatedBy: { stageId: "critic", attempt: 1 } },
  { stage: "critic", from: 87, to: 82, verdict: "pass" },
  { stage: "build", from: 79 },
]);

const face = (of: ReturnType<typeof workCard>) => cardFace(words, { ...of, motion: { key: "working", reason: null, since: null, due: false } as never, working: 1, workingSinceMs: null, origin: "task" as never, priority: "normal" }, null);

test("a pipeline's runs stand newest first, what comes next over them", () => {
  const { lanes: [plan], loose } = taskWork(words, workCard([PLAN]));
  expect(names(plan!.runs)).toEqual(["Build", "Critic try 2", "Design try 2", "Critic", "Design", "Plan"]);
  expect(plan!.ahead.map(({ name }) => name)).toEqual(["Review", "Verify"]);
  expect(plan!.now).toEqual({ head: "Working on Build", rest: null });
  expect(loose).toEqual([]);
});

test("a run says how it stands, where it sent the work and how long it took, and nothing the records do not hold", () => {
  const [build, critic2, design2, critic, design, plan] = taskWork(words, workCard([PLAN])).lanes[0]!.runs;
  expect([build!.state, critic2!.state, critic!.state, plan!.state]).toEqual(["run", "done", "back", "done"]);
  expect(critic!.result).toBe("Sent back to Design: dates run into amounts");
  expect(plan!.result).toBe("Each payment rounds up");
  expect([design!.result, design2!.result, build!.result]).toEqual([null, null, null]);
  expect(build!.subject).toBeNull();
  expect([build!, plan!].map((talk) => plain(lengthText(words, talk)))).toEqual(["1h 19m so far", "9m"]);
  /* A failed run whose work went nowhere is a failure, and says so with no result on record. */
  const failed = taskWork(words, workCard([lane("a", ["build"], [{ stage: "build", from: 30, to: 20, state: "failed" }], { state: "needs_decision" })])).lanes[0]!.runs[0]!;
  expect([failed.state, failed.result]).toEqual(["fail", "Failed"]);
});

test("a paused pipeline has no run at work, says who paused it, and gives no length it cannot know", () => {
  const paused = lane("refund", ["plan", "build", "review"], [{ stage: "plan", from: 235, to: 224 }, { stage: "build", from: 157 }], {
    state: "paused", pausedState: "running", pausedAt: ago(123), pause: { reason: "", actor: { kind: "agent", role: "orchestrator", designatedSeat: true } },
  } as never);
  const [work] = taskWork(words, workCard([paused])).lanes;
  expect(work!.runs.map((talk) => talk.state)).toEqual(["pause", "done"]);
  /* Its stopped stage is the row above; only what follows it is still to come. */
  expect(work!.ahead.map(({ name }) => name)).toEqual(["Review"]);
  expect(lengthText(words, work!.runs[0]!)).toBeNull();
  expect([plain(work!.now.head), work!.now.rest, plain(nowLine(words, work!))]).toEqual(["Paused for 2h 3m", "by the orchestrator", "Paused for 2h 3m, by the orchestrator"]);
  const stopped = lane("refund", ["build"], [{ stage: "build", from: 157, over: { suspension: { reason: "pause", detail: "", requestedAt: ago(124), stoppedAt: ago(123) } } }], { state: "paused", pausedAt: ago(123) } as never);
  expect(plain(lengthText(words, taskWork(words, workCard([stopped])).lanes[0]!.runs[0]!))).toBe("34m");
});

test("a stage waiting for its first run is still to come, and an ended pipeline has nothing to come", () => {
  const draft = lane("draft", ["plan", "build"], [], { state: "draft", cursor: null });
  expect(taskWork(words, workCard([draft])).lanes[0]!.ahead.map(({ name }) => name)).toEqual(["Plan", "Build"]);
  const over = lane("over", ["plan", "build"], [{ stage: "plan", from: 60, to: 50 }], { state: "closed", cursor: null, closedAt: ago(40) });
  const work = taskWork(words, workCard([over, PLAN]));
  expect(work.lanes.map((entry) => [entry.id, entry.over])).toEqual([["plan", false], ["over", true]]);
  expect(work.lanes[1]!.ahead).toEqual([]);
});

test("the opened card lists the unfinished pipelines in the closed card's order, a stopped merge among them", () => {
  const over = lane("over", ["build"], [{ stage: "build", from: 60, to: 50 }], { state: "closed", cursor: null, closedAt: ago(40) });
  const stopped = lane("swap", ["build"], [{ stage: "build", from: 90, to: 70 }], { state: "completed", cursor: null, closedAt: ago(70), merge: { state: "blocked", prNumber: 12, reason: "conflict with the base branch", blockedAt: ago(20), updatedAt: ago(20), updates: [] } } as never);
  for (const order of [[stopped, over, PLAN], [PLAN, over, stopped]]) {
    const of = workCard(order);
    const drawn = closedWork(words, of, face(of), { answers: false, remote: false }).chains.map((chain) => chain.summary.pipeline.id);
    expect(drawn).toEqual(order.filter((entry) => entry !== over).map((entry) => entry.id));
    expect(taskWork(words, of).lanes.map((entry) => entry.id)).toEqual([...drawn, "over"]);
  }
});

test("twenty runs of two stages keep their order and their numbers", () => {
  const { runs } = taskWork(words, workCard([longLane()])).lanes[0]!;
  expect(runs).toHaveLength(20);
  expect(names(runs).slice(0, 3)).toEqual(["Review try 10", "Build try 10", "Review try 9"]);
  expect(names(runs).at(-1)).toBe("Build");
  expect(runs.every((talk, index) => index === 0 || talk.startedMs! < runs[index - 1]!.startedMs!)).toBe(true);
});

test("a conversation outside a pipeline says its role, its title and its state from the records", () => {
  const need = { subject: "conversation", kind: "question", file: {}, reason: { kind: "question", header: "Which date?" } } as unknown as NeedReason;
  const { loose } = taskWork(words, workCard([], [
    member("old", { from: 400, to: 380, file: { durableLineage: { role: "verifier" } as never } }),
    member("now", { from: 17, latest: "Matching the log to receipts" }),
    member("cut", { from: 300, to: 290, state: "killed" }),
    member("asks", { from: 200, to: 190, state: "waiting", needsYou: true }),
    member("again", { from: 90, state: "working", file: { sessionStartedAt: ago(500), lastTurn: { startedAt: WORK_NOW - 4 * 60_000, endedAt: null } } }),
  ].map((entry) => (entry.key === "asks" ? { ...entry, need } : entry))));
  expect(loose.map((talk) => [talk.key, talk.state])).toEqual([["now", "run"], ["asks", "ask"], ["cut", "fail"], ["old", "done"], ["again", "run"]]);
  expect(loose.map((talk) => talk.role)).toEqual(["Agent", "Agent", "Agent", "Verifier", "Agent"]);
  expect(loose[0]!.result).toBe("Matching the log to receipts");
  expect(loose[1]!.result).toStartWith("Which date?");
  expect([loose[2]!.result, loose[3]!.result]).toEqual(["Stopped", null]);
  /* One taken up again has worked since this turn, whenever it was first opened. */
  expect(plain(lengthText(words, loose[4]!))).toBe("4m so far");
  expect(plain(spokenTalk(words, loose[3]!))).toBe(`Verifier, Talk old, finished, started ${clockOf(loose[3]!.startedMs!)}, 20m`);
});

test("an agent over an open turn has not finished: it says it waits on a check, or that it has gone quiet", () => {
  const checking = { ...member("check", { from: 9, latest: "Reading the log" }), activity: "checking" as const };
  const silent = { ...member("silent", { from: 40, state: "stalled" }), activity: "idle" as const };
  const card = workCard([], [checking, silent]);
  expect(taskWork(words, card).loose.map((talk) => [talk.key, talk.state, talk.result])).toEqual([["check", "run", "Waiting on a check"], ["silent", "wait", "Idle"]]);
  expect(closedWork(words, card, face(card), { answers: false, remote: false }).finished).toEqual({ pipelines: 0, talks: 0, failed: 0 });
});

test("a review loop's rounds are rows of their own, once each", () => {
  const loop = lane("loop", ["build", "review"], [{ stage: "build", from: 90, to: 60 }, { stage: "review", from: 58, to: 20 }], { state: "completed", cursor: null, closedAt: ago(20) });
  const round = (n: number, state: string, minutes: number, conversationId: string | null) => ({ kind: "round", key: `round-${n}`, pipelineId: "loop", stageId: "review", n, state, atMs: WORK_NOW - minutes * 60_000, conversation: { path: null, conversationId } });
  const past = [round(1, "REQUEST_CHANGES", 57, "conversation_round-1"), round(2, "APPROVE", 30, "conversation_loop-review-1"), round(3, "APPROVE", 25, null)] as unknown as ReturnType<typeof workCard>["past"];
  const { runs } = taskWork(words, workCard([loop], [], { past })).lanes[0]!;
  expect(runs.map((talk) => [talk.key, talk.round, talk.state])).toEqual([["round-1", "round 1", "back"], ["loop:review:1", null, "done"], ["loop:build:1", null, "done"]]);
});

test("a conversation the board folded away is a row and a count like any other", () => {
  const folded = (id: string, from: number, to: number, state: "killed" | "done") => { const { key, file } = member(id, { from, to, state }); return { key, file, state, working: false, latest: null }; };
  const card = workCard([], [member("now", { from: 12 })], { folded: [folded("stopped", 90, 60, "killed"), folded("over", 40, 30, "done")] });
  expect(taskWork(words, card).loose.map((talk) => [talk.key, talk.state])).toEqual([["now", "run"], ["over", "done"], ["stopped", "fail"]]);
  expect(closedWork(words, card, face(card), { answers: false, remote: false }).finished).toEqual({ pipelines: 0, talks: 1, failed: 1 });
});

test("days hold the conversations that started on them, newest day first", () => {
  const day = 24 * 60;
  const { loose } = taskWork(words, workCard([], [member("a", { from: 13 }), member("b", { from: 34 }), member("c", { from: 353, to: 312 }), member("d", { from: day + 10, to: day }), member("e", { from: 2 * day + 10, to: 2 * day })]));
  expect(talkDays(loose, WORK_NOW).map(({ talks }) => talks.map((talk) => talk.key))).toEqual([["a", "b", "c"], ["d"], ["e"]]);
});

test("‹ › walk the list in its own order, each conversation once", () => {
  const work = taskWork(words, workCard([PLAN], [member("texts", { from: 17 }), member("same", { from: 60, file: { conversationId: "conversation_plan-build-1" } })]));
  expect(names(talkOrder(work))).toEqual(["Build", "Critic try 2", "Design try 2", "Critic", "Design", "Plan", "Agent"]);
  expect(talkPlace(work, "conversation_plan-plan-1")).toMatchObject({ n: 6, count: 7, previous: { role: "Design" }, next: { role: "Agent" } });
  expect(talkPlace(work, "conversation_plan-build-1")!.previous).toBeNull();
  expect(talkPlace(work, "conversation_elsewhere")).toBeNull();
});

test("a closed card draws a chain for each unfinished pipeline, then who works outside one, then counts", () => {
  const paused = lane("refund", ["build"], [{ stage: "build", from: 50 }], { state: "paused" });
  const done = lane("banks", ["build"], [{ stage: "build", from: 300, to: 290 }], { state: "completed", cursor: null, closedAt: ago(280) });
  const talks = [member("texts", { from: 17 }), member("terms", { from: 300, to: 280 }), member("cut", { from: 200, to: 190, state: "killed" })];
  const whole = workCard([PLAN, paused, done], talks);
  const closed = closedWork(words, whole, face(whole), { answers: false, remote: false });
  expect(closed.chains.map((entry) => entry.summary.pipeline.id)).toEqual(["plan", "refund"]);
  expect(closed.now.map((talk) => talk.key)).toEqual(["texts"]);
  expect([closed.several, closed.left, closed.finished]).toEqual([true, 0, { pipelines: 1, talks: 1, failed: 1 }]);
  /* Three is all a closed card draws; the rest is a number. */
  const crowd = workCard([PLAN, paused, lane("third", ["build"], [{ stage: "build", from: 5 }]), lane("fourth", ["build"], [{ stage: "build", from: 3 }])], talks);
  const full = closedWork(words, crowd, face(crowd), { answers: false, remote: false });
  expect([full.chains.length, full.now.length, full.left]).toEqual([3, 0, 2]);
  /* With nothing under way the pipeline that ended speaks for the card, and nothing is counted beside it. */
  const over = workCard([done], [talks[1]!]);
  const quiet = closedWork(words, over, face(over), { answers: false, remote: false });
  expect([quiet.chains.length, quiet.finished]).toEqual([1, { pipelines: 0, talks: 0, failed: 0 }]);
});

test("the current stage can name its activity without changing its role", () => {
  const running = structuredClone(PLAN);
  running.name = "Setup";
  running.stages.find(stage => stage.id === "build")!.doing = "Drawing menus";
  const { lanes: [plan] } = taskWork(words, workCard([running]));
  expect(plan!.name).toBe("Setup");
  expect(plan!.now.head).toBe("Drawing menus");
  expect(plan!.runs[0]!.role).toBe("Build");
});
