import { expect, test, setSystemTime } from "bun:test";
import { buildNeedsYouQueue } from "@/components/attention/attentionQueue";
import { needsYouSections } from "@/components/attention/needsYouPanel";
import { conversationNeed, SYSTEM_CLEAR_CARD_SECONDS } from "@/components/attention/needReason";
import type { FileEntry } from "@/lib/types";
import type { Pipeline, PipelineStageAttempt } from "@/lib/pipelines/types";
import { prototypeReviewNotices, withPrototypeReviewSummaries } from "@/lib/prototypeReview/read";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import type { BoardTask } from "@/lib/tasks/types";
import { evaluateLiveness } from "@/lib/lifecycle/liveness";
import { translate } from "@/lib/i18n/core";
import { DismissalError } from "./dismissals";
import { attentionLiveness, needsYouEntries, needsYouAnswer, needsYouEvidence, readNeedsYou, type NeedsYouReadSources, type NeedsYouEvidencePorts } from "./needsYouRead";

const now = Date.parse("2026-10-09T00:00:00Z") / 1000;
const at = new Date((now - 100) * 1000).toISOString();
const file = (id: string, extra: object = {}, project = "project-a") => ({ root: "claude-projects", name: id, path: id, project, title: id, kind: "session", engine: "claude", fmt: "claude",
  parent: null, mtime: now - 100, size: 1, activity: "idle", proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null, conversationId: `conversation_${id}`, ...extra }) as FileEntry;
const lane = (id: string, state: string) => ({ id, task: id, taskIds: ["task-a"], project: "project-a", state, createdAt: at, stages: [], runs: [], cursor: { stageId: null }, stateDetail: null }) as unknown as Pipeline;
export const fixture = () => ({ files: [
  file("seat", { bridgeAsks: [{ id: "ask-1", at, seq: 1, body: "Choose one" }, { id: "ask-2", at, seq: 2, body: "Choose two" }] }),
  file("question", { pendingQuestion: { kind: "question", toolUseId: "question-1", askedAt: at, questions: [{ header: "Which?" }] } }),
  file("plan", { pendingQuestion: { kind: "plan", toolUseId: "plan-1", askedAt: at } }),
  file("permission", { pendingPermission: { id: "permission-1", since: at, tool: "shell", command: "build" } }),
  file("scraped", { waitingInput: { since: now - 100, screenTail: "Allow?", menu: null } }),
  file("delivery", { stuckDelivery: { state: "delivery-uncertain", since: at } }),
  file("spawn:launch-a", { spawn: { state: "failed", admittedAt: (now - 100) * 1000, error: "launch failed" } }),
  file("memory", { memoryKill: { at } }),
  file("ask", { operatorAsk: { id: "operator-ask", messageAt: (now - 100) * 1000, gist: "Choose a variant", state: "open" } }),
  file("other", { waitingInput: { since: now - 100 } }, "project-b"),
], pipelines: [lane("decision", "needs_decision"), lane("review", "needs_review")], tasks: [
  { id: "task-a", project: "project-a", text: "Layout", status: "assigned", assignments: [], prototypeReview: { latestReviewId: "round-a", waitingReviewId: "round-a", rounds: 1, title: "Layout", createdAt: at } } as unknown as BoardTask,
] });
const decision = { id: "update-a", project: "project-a", at, blockers: null };
const ports = (body = fixture()): NeedsYouEvidencePorts => ({ tasks: body.tasks, pipelines: body.pipelines, dismissals: [], reports: null, admissions: [], unavailable: [] });

test("an invalid projection cursor retains the dismissal error used by request handlers", () => {
  try {
    needsYouAnswer(fixture(), null, now, "project-a", ports(), { cursor: "missing-row" });
    throw new Error("expected an invalid cursor refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(DismissalError);
    expect(error).toMatchObject({ code: "INVALID_CURSOR", status: 400 });
  }
});

function sources(overrides: Partial<NeedsYouReadSources> = {}) {
  const calls: string[] = [];
  const readers: NeedsYouReadSources = {
    board: async () => { calls.push("board"); return fixture(); },
    tasks: async () => { calls.push("tasks"); return fixture().tasks; },
    pipelines: async () => { calls.push("pipelines"); return fixture().pipelines; },
    dismissals: async () => { calls.push("dismissals"); return []; },
    reports: async () => { calls.push("bridge"); return null; },
    admissions: async () => { calls.push("admissions"); return []; },
    identity: async () => { calls.push("identity"); return id => id; },
    ended: async () => { calls.push("liveness"); return { ids: new Set(), complete: true }; },
    decision: async () => { calls.push("update"); return null; },
    locale: async () => "en",
    ...overrides,
  };
  return { readers, calls };
}

test("the current transcript host distinguishes an interrupted turn from an unproven launch and live work", async () => {
  setSystemTime(new Date(now * 1000));
  try {
    const worker = file("builder", { generation: 2, proc: "running", activity: "live",
      memoryKill: { at, limit: "shared", limitBytes: 4 * 2 ** 30, fatal: false },
      lastTurn: { startedAt: Date.parse(at) - 1000, endedAt: null },
      agentActivity: { lastRecordAt: now * 1000, lastToolCallAt: now * 1000 - 1000 },
      durableLineage: { memberships: [{ kind: "pipeline", containerId: "lane", stageId: "build", slot: "build:1", round: 1 }] } });
    const pipeline = { ...lane("lane", "running"), cursor: { stageId: "build" }, runs: [{ stageId: "build", attempts: [
      { n: 1, conversationId: worker.conversationId, agentPath: worker.path, state: "running", startedAt: at },
    ] }] } as unknown as Pipeline;
    const body = { files: [worker], pipelines: [pipeline], tasks: [] };
    for (const [state, path, expected] of [
      ["gone", worker.path, "interrupted"], ["unknown", worker.path, "unverified"],
      ["alive", worker.path, "resumed"], ["gone", "previous", "resumed"],
    ] as const) {
      const host = { state, kind: "structured" as const, pid: null };
      const turnState = "busy" as const;
      const verified = state !== "unknown";
      const verdict = evaluateLiveness({ host, turnState, turnVerified: verified, silentForMs: 1000,
        launchAgeMs: 100000, startingGraceMs: 10000, stallAfterMs: 180000 });
      if (state === "gone") expect(verdict).toMatchObject({ lifecycle: "stalled", reason: "host_gone_turn_open" });
      if (!verified) expect(verdict.lifecycle).toBe("gone");
      const { readers } = sources({ board: async () => body, pipelines: async () => body.pipelines, tasks: async () => [],
        ended: async () => attentionLiveness([{ ...verdict, host, turnState, verified,
          conversationId: worker.conversationId!, transcriptPath: path }], true) });
      const read = () => readNeedsYou(worker.project, { kinds: ["memory"], full: true }, "panel", readers);
      worker.attentionRoute = { key: "reason:" + worker.path + ":memory:" + at, owner: "seat", seat: "conversation_seat" };
      expect((await read()).routedToSeat).toBe(expected === "resumed" ? undefined : 1);
      delete worker.attentionRoute;
      const row = (await read()).rows[0]!;
      expect(row.evidence).toContainEqual(expect.objectContaining({ code: expected }));
      expect(row.line.includes("resume the agent")).toBe(expected === "interrupted");
      expect(row.line.includes("continued working")).toBe(expected === "resumed");
    }
  } finally { setSystemTime(); }
});

test("read selects update sources before board preparation and memory omits update reads", async () => {
  setSystemTime(new Date(now * 1000));
  try {
    const update = sources();
    expect((await readNeedsYou("project-a", { kinds: ["update"] }, "panel", update.readers)).partial).toBeUndefined();
    expect(update.calls).toEqual(["update"]);
    const memory = sources();
    const result = await readNeedsYou("project-a", { kinds: ["memory"] }, "panel", memory.readers);
    expect(result.rows.map(row => row.kind)).toEqual(["memory"]);
    expect(memory.calls).toEqual(["board", "tasks", "pipelines", "dismissals", "admissions", "identity", "liveness"]);
  } finally { setSystemTime(); }
});

test("expiry during a native read stops later sources without waiting for a timer", async () => {
  setSystemTime(new Date(now * 1000));
  const input = sources({ board: async () => { setSystemTime(new Date(now * 1000 + 3500)); return fixture(); } });
  try {
    const answer = await readNeedsYou("project-a", { cursor: "missing-cursor" }, "panel", input.readers);
    expect(answer).toMatchObject({ partial: true, countIsLowerBound: true, count: 0, rows: [] });
    expect(answer.omissions).toEqual(expect.arrayContaining(["board", "dismissals", "bridge", "self-update"]));
    expect(input.calls).toEqual([]);
  } finally { setSystemTime(); }
});

test("a read at the audited population returns explicit partial evidence at its cutoff", async () => {
  setSystemTime(new Date(now * 1000));
  const body = {
    files: Array.from({ length: 17_087 }, (_, i) => file(`retained-${i}`, i === 0 ? { memoryKill: { at } } : {})),
    tasks: Array.from({ length: 3886 }, (_, i) => ({ id: `retained-task-${i}`, project: "project-a", status: "done", assignments: [] }) as unknown as BoardTask),
    pipelines: Array.from({ length: 2795 }, (_, i) => lane(`retained-lane-${i}`, "completed")),
  };
  const input = sources({ board: async () => body, tasks: async () => { setSystemTime(new Date(now * 1000 + 3500)); return body.tasks; } });
  try {
    const answer = await readNeedsYou("project-a", { kinds: ["memory"] }, "panel", input.readers);
    expect(answer).toMatchObject({ partial: true, countIsLowerBound: true, rows: [], omissions: expect.arrayContaining(["tasks", "liveness", "row-evidence"]) });
    /* One memory row, and no form: the operator's count is zero. */
    expect(answer.rowCount).toBe(1);
    expect(answer.count).toBe(0);
    expect(answer).not.toHaveProperty("nextCursor");
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(24_000);
    expect(input.calls).toEqual([]);
  } finally { setSystemTime(); }
});

test("row evidence stops at the pinned cutoff even when timers have not run", () => {
  setSystemTime(new Date(now * 1000));
  const body = fixture();
  try {
    const answer = needsYouAnswer(body, null, now, "project-a", { ...ports(body),
      admissions: [{ conversationId: "conversation_seat", at }],
      canonicalConversationId: id => { setSystemTime(new Date(now * 1000 + 3500)); return id; },
    }, { deadlineAt: now * 1000 + 3500 });
    expect(answer).toMatchObject({ partial: true, countIsLowerBound: true, omissions: expect.arrayContaining(["row-evidence", "cleared"]) });
    expect(answer.rows.length).toBeLessThan(answer.rowCount);
    expect(answer).not.toHaveProperty("nextCursor");
  } finally { setSystemTime(); }
});

test("cancellation releases a held board read and never starts another source", async () => {
  const started = Promise.withResolvers<AbortSignal>(), held = Promise.withResolvers<ReturnType<typeof fixture>>();
  const controller = new AbortController();
  const input = sources({ board: async signal => { started.resolve(signal); return held.promise; } });
  const reading = readNeedsYou("project-a", { signal: controller.signal }, "panel", input.readers);
  const signal = await started.promise;
  controller.abort(Error("caller left"));
  try {
    expect(await reading).toMatchObject({ partial: true, omissions: expect.arrayContaining(["board"]), rows: [] });
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(controller.signal.reason);
    expect(input.calls).toEqual([]);
  } finally { held.resolve(fixture()); }
});

test("a failed source returns named partial evidence beside retained rows", async () => {
  setSystemTime(new Date(now * 1000));
  try {
    const input = sources({ reports: async () => { throw Error("store unavailable"); } });
    const answer = await readNeedsYou("project-a", { kinds: ["decision"] }, "panel", input.readers);
    expect(answer).toMatchObject({ partial: true, omissions: ["bridge"], unavailable: expect.arrayContaining(["bridge"]) });
    expect(answer.rows.map(row => row.kind)).toEqual(["decision", "decision"]);
  } finally { setSystemTime(); }
});

test("the project read equals the panel projection in order, covering every row kind", () => {
  const body = fixture();
  const expected = needsYouSections(buildNeedsYouQueue(body.files, body.pipelines, now, [], decision, body.tasks), "project-a").find(s => s.project === "project-a")!.entries;
  const actual = needsYouEntries(body, decision, now, "project-a");
  expect(actual.map(r => r.id)).toEqual(expected.map(r => r.id));
  const answer = needsYouAnswer(body, decision, now, "project-a", ports(body));
  expect(new Set(answer.rows.map(r => r.kind))).toEqual(new Set(["decision", "question", "plan", "permission", "delivery", "launch", "memory", "ask", "lane-decision", "lane-review", "prototype", "update"]));
  expect(answer.rows.find(r => r.kind === "update")).toMatchObject({ target: null, stale: false });
  expect(answer.rows.filter(r => r.kind === "decision").map(r => r.target)).toEqual([{ kind: "report", seq: 1 }, { kind: "report", seq: 2 }]);
});

test("the status count holds the open forms alone; every other row stays a diagnostic row", () => {
  /* Zero forms and a parked lane in a project with no active seat: the operator's count is zero. */
  const parked = { files: [], pipelines: [lane("parked", "needs_decision")], tasks: [] };
  const stopped = needsYouAnswer(parked, null, now, "project-a", { ...ports(), tasks: [], pipelines: parked.pipelines });
  expect(stopped).toMatchObject({ count: 0, rowCount: 1 });
  expect(stopped.rows.map(row => row.kind)).toEqual(["lane-decision"]);
  /* One open form beside the stops: exactly one. */
  const form = { id: "task-form", project: "project-a", text: "Layout", status: "assigned", assignments: [],
    prototypeReview: { latestReviewId: "round-form", waitingReviewId: "round-form", rounds: 1, title: "Layout", createdAt: at } } as unknown as BoardTask;
  const mixed = { files: [file("memory", { memoryKill: { at } })], pipelines: [lane("parked", "needs_decision"), lane("review", "needs_review")], tasks: [form] };
  expect(needsYouAnswer(mixed, null, now, "project-a", { ...ports(), tasks: mixed.tasks, pipelines: mixed.pipelines })).toMatchObject({ count: 1, rowCount: 4 });
  /* The form answered and its delivery stuck: a record, never a form waiting on the operator. */
  const answered = { ...form, prototypeReview: { latestReviewId: "round-form", waitingReviewId: null, rounds: 1, title: "Layout", createdAt: at,
    undelivered: [{ reviewId: "round-form", title: "Layout", at }] } } as unknown as BoardTask;
  const stuck = needsYouAnswer({ ...mixed, tasks: [answered] }, null, now, "project-a", { ...ports(), tasks: [answered], pipelines: mixed.pipelines });
  expect(stuck.count).toBe(0);
  expect(stuck.rows.find(row => row.kind === "prototype")?.subject).toEqual({ reviewId: "round-form" });
  /* The seat's form page reads the same count: undelivered answers wait on nobody. */
  const page = needsYouAnswer({ ...mixed, tasks: [answered], files: [] }, null, now, "project-a", { ...ports(), tasks: [answered], pipelines: mixed.pipelines },
    { kinds: ["prototype", "lane-decision", "lane-review"], full: true }, "stale-first", { rows: Number.MAX_SAFE_INTEGER, bytes: Infinity });
  expect(page).toMatchObject({ count: 0, rowCount: 3 });
});

test("role-bearing rows retain localized lane labels and the conversation's question text", () => {
  for (const [role, labels] of [["builder", { en: "Builder", uk: "Білдер" }], ["legacy-fixture", { en: "legacy-fixture", uk: "legacy-fixture" }]] as const) {
    const pipeline = lane("named-role", "needs_decision");
    pipeline.stages = [{ id: "run", kind: "run", role: { roleId: role } }] as Pipeline["stages"];
    pipeline.cursor = { stageId: "run" } as Pipeline["cursor"];
    const question = file("named-question", { pendingQuestion: { kind: "question", toolUseId: "named-question", askedAt: at, questions: [{ header: "Choose" }] }, durableLineage: { role, memberships: [] } });
    const body = { files: [question], pipelines: [pipeline], tasks: [] };
    for (const locale of ["en", "uk"] as const) {
      const answer = needsYouAnswer(body, null, now, "project-a", { ...ports(), tasks: [], pipelines: [pipeline] }, { locale });
      expect(answer.rowCount).toBe(2);
      expect(answer.count).toBe(0);
      expect(answer.rows.find(row => row.kind === "lane-decision")!.line).toContain(labels[locale].toLocaleLowerCase());
      /* The question in the agent's words, and one sentence on what to do. */
      expect(answer.rows.find(row => row.kind === "question")).toMatchObject({ question: "Choose", line: translate(locale, "needs.ask.question") });
    }
  }
});


test("later messages, turns, settled hosts, task and lane evidence are facts; missing sources imply nothing", () => {
  const body = fixture();
  const question = body.files.find(f => f.name === "question")!;
  question.proc = "done";
  question.lastTurn = { startedAt: (now - 50) * 1000, endedAt: (now - 40) * 1000 } as FileEntry["lastTurn"];
  question.durableLineage = { memberships: [{ kind: "pipeline", containerId: "decision" }] } as FileEntry["durableLineage"];
  const lane = body.pipelines[0]!;
  lane.state = "completed";
  const task = body.tasks[0]!;
  task.status = "done";
  task.assignments = [{ path: question.path, conversationId: question.conversationId, at }] as BoardTask["assignments"];
  const facts = { ...ports(body), admissions: [{ conversationId: question.conversationId!, at: new Date((now - 40) * 1000).toISOString() }], unavailable: ["forge"] };
  const answer = needsYouAnswer(body, decision, now, "project-a", facts, { full: true });
  const row = answer.rows.find(r => r.kind === "question")!;
  expect(row.stale).toBe(true);
  expect(row.evidence.map(e => typeof e === "string" ? e : e.code)).toEqual(expect.arrayContaining(["operator-wrote", "later-turn", "ended", "task-done", "lane-moved"]));
  expect(answer.unavailable).toEqual(["forge"]);
  const fresh = needsYouAnswer(fixture(), decision, now, "project-a", { ...ports(), unavailable: ["liveness", "forge"] });
  expect(fresh.rows.filter(r => r.kind !== "update").every(r => !r.stale)).toBe(true);
});

test("a launch task is found by its launch identity and a later assignment is evidence of relaunch", () => {
  const body = fixture();
  body.tasks[0]!.assignments = [{ launchId: "launch-a", path: null, at }, { launchId: "launch-b", path: "later", at: new Date((now - 20) * 1000).toISOString() }] as BoardTask["assignments"];
  const answer = needsYouAnswer(body, null, now, "project-a", ports(body));
  const row = answer.rows.find(r => r.kind === "launch")!;
  expect(row.taskId).toBe("task-a");
  expect(row.evidence).toContain("relaunched: The task gained a later assignment");
});

test("a lane asks while one of its tasks is open, and known PR and merge states suggest it no longer asks", () => {
  const body = fixture();
  body.tasks[0]!.status = "done";
  body.tasks.push({ ...body.tasks[0]!, id: "task-b", status: "assigned" });
  body.pipelines[0]!.taskIds = ["task-a", "task-b"];
  const entry = needsYouEntries(body, null, now, "project-a").find(e => e.kind === "pipeline" && e.row.pipeline.id === "decision")!;
  expect(needsYouEvidence(entry, ports(body)).some(e => e.code === "task-done")).toBe(false);
});

test("pagination returns every row once, at most forty and twenty-four KB, with kind filters intact", () => {
  const base = fixture();
  const body = { ...base, files: Array.from({ length: 95 }, (_, n) => file(`question-${n}`, { title: "Питання ".repeat(120), pendingQuestion: { kind: "question", toolUseId: `q-${n}`, askedAt: at, questions: [{ header: "Обирайте ".repeat(40) }] } })), pipelines: [], tasks: [] };
  const facts = { ...ports(), tasks: [], pipelines: [] };
  let cursor: string | undefined;
  const ids: string[] = [];
  do {
    const page = needsYouAnswer(body, null, now, "project-a", facts, { cursor, kinds: ["question"] });
    expect(page.rows.length).toBeLessThanOrEqual(40);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(24_000);
    ids.push(...page.rows.map(r => r.id));
    cursor = page.nextCursor;
  } while (cursor);
  expect(ids).toHaveLength(95);
  expect(new Set(ids).size).toBe(95);
});


test("forge, merge and newer work are stale hints; lane detail and update blockers remain context", () => {
  const body = fixture();
  const entry = needsYouEntries(body, null, now, "project-a").find(e => e.kind === "pipeline")!;
  if (entry.kind !== "pipeline") throw new Error("fixture has no lane");
  const lane = entry.row.pipeline;
  lane.stateDetail = "An operator decision is still requested";
  const held = ports(body);
  expect(needsYouEvidence(entry, held)).toMatchObject([{ code: "detail", stale: false }]);
  for (const state of ["merged", "closed"] as const) {
    const evidence = needsYouEvidence(entry, { ...held, workLinks: { pipelines: { [lane.id]: { links: [{ state, checkedAt: at }] } }, tasks: {} } as never });
    expect(evidence).toEqual(expect.arrayContaining([expect.objectContaining({ code: `pr-${state}`, stale: true, at })]));
  }
  lane.merge = { state: "waiting-checks", updatedAt: at } as Pipeline["merge"];
  expect(needsYouEvidence(entry, held).some(e => e.code === "merge-queued" && e.stale)).toBe(true);
  body.pipelines.push({ ...lane, id: "new-lane", createdAt: new Date((now - 5) * 1000).toISOString() });
  expect(needsYouEvidence(entry, ports(body)).some(e => e.code === "newer-work" && e.stale)).toBe(true);
});

const prototypeTime = (offset: number) => new Date(Date.parse(at) + offset).toISOString();
const stageAttempt = (n: number, offset: number) => ({
  n, startedAt: prototypeTime(offset), completedAt: prototypeTime(offset + 2),
  state: "passed", verdict: { status: "pass" },
}) as PipelineStageAttempt;

function terminalPrototype(firstStage: "visual" | "audit" = "audit") {
  const publishing = lane("publishing", "completed");
  const edges = [[firstStage, "prototype"], ["prototype", "proto-critic"], ["proto-critic", "proto-publish"],
    ["proto-fix", "proto-critic"], ["proto-publish", null]] as const;
  publishing.stages = edges.map(([id, next]) => ({ id, kind: "run", next, prompt: id })) as Pipeline["stages"];
  publishing.stages.find(stage => stage.id === "proto-critic")!.onFail = { to: "proto-fix", maxRounds: 2, onExhausted: "park" };
  publishing.runs = [
    { stageId: firstStage, attempts: [stageAttempt(1, -12)] },
    { stageId: "prototype", attempts: [stageAttempt(1, -10)] },
    { stageId: "proto-critic", attempts: [
      { ...stageAttempt(1, -8), state: "failed", verdict: { status: "fail" } },
      stageAttempt(2, -4),
    ] },
    { stageId: "proto-fix", attempts: [stageAttempt(1, -6)] },
    { stageId: "proto-publish", attempts: [stageAttempt(1, 299)] },
  ];
  publishing.cursor = null;
  publishing.closedAt = prototypeTime(302);
  const task = fixture().tasks[0]!;
  delete task.prototypeReview;
  const round: PrototypeReviewRound = {
    id: "round-a", taskId: task.id, project: task.project, title: "Choose a layout", createdAt: prototypeTime(300),
    source: { conversationId: "publisher", pipelineId: publishing.id, stageId: "proto-publish", attempt: 1 },
    publicationKey: "fixture-publication", inputDigest: "fixture-digest", variants: [],
    questions: [{ id: "layout", text: "Which layout?", options: [{ label: "Compact" }, { label: "Spacious" }] }],
  };
  task.prototypeReviews = [round];
  return { task, publishing, round, body: { files: [], tasks: [task], pipelines: [publishing] } };
}

test.each(["visual", "audit"] as const)("a terminal prototype with a %s stage stays current through completion and merge", async firstStage => {
  const { task, publishing, round, body } = terminalPrototype(firstStage);
  const board = { ...body, tasks: withPrototypeReviewSummaries([task], new Map(), now * 1000),
    prototypeReviewNotices: prototypeReviewNotices([task], now * 1000) };
  const input = sources({ board: async () => board, tasks: async () => [task], pipelines: async () => [publishing] });
  const closedAt = publishing.closedAt;
  const attempt = publishing.runs.find(run => run.stageId === "proto-publish")!.attempts;
  const passed = attempt[0]!;
  publishing.state = "running";
  publishing.cursor = { stageId: "proto-publish", state: "running", input: null, activatedBy: null };
  publishing.closedAt = null;
  attempt[0] = { ...passed, state: "running", completedAt: null, verdict: null };
  setSystemTime(new Date(now * 1000));
  try {
    const expectCurrent = async () => {
      const answer = await readNeedsYou("project-a", { kinds: ["prototype"], full: true }, "panel", input.readers);
      expect(answer).toMatchObject({ count: 1, staleCount: 0, rows: [{
        subject: { reviewId: round.id }, target: { kind: "prototype", taskId: task.id, reviewId: round.id },
        stale: false, evidence: [],
      }] });
    };
    await expectCurrent();
    attempt[0] = passed;
    publishing.state = "completed";
    publishing.cursor = null;
    publishing.closedAt = closedAt;
    await expectCurrent();
    publishing.merge = { state: "merged", updatedAt: prototypeTime(303) } as Pipeline["merge"];
    await expectCurrent();
  } finally { setSystemTime(); }
});

test.each(["proto-fix", "proto-publish", "follow-up"] as const)("work started in %s after publication supersedes the round's source", stageId => {
  const { publishing, body } = terminalPrototype();
  publishing.state = "running";
  publishing.closedAt = null;
  if (stageId === "follow-up") {
    const publisher = publishing.stages.find(stage => stage.id === "proto-publish")!;
    publisher.next = stageId;
    publishing.stages.push({ ...publisher, id: stageId, next: null });
    publishing.runs.push({ stageId, attempts: [] });
  }
  const run = publishing.runs.find(run => run.stageId === stageId)!;
  run.attempts.push(stageAttempt(run.attempts.length + 1, 400));
  const answer = needsYouAnswer(body, null, now, "project-a", ports(body), { kinds: ["prototype"], full: true });
  expect(answer).toMatchObject({ count: 1, staleCount: 1, rows: [{
    subject: { reviewId: "round-a" }, stale: true, evidence: [{ code: "lane-moved-past", stale: true }],
  }] });
});

test.each([
  { name: "a retry of the publisher", stageId: "proto-publish", stale: true },
  { name: "a fix activated by the publisher", stageId: "proto-fix", activation: "proto-publish", stale: true },
  { name: "a fix activated by an unrelated attempt", stageId: "proto-fix", activation: "proto-critic", stale: false },
  { name: "a historical retry", stageId: "proto-publish", historical: true, stale: false },
  { name: "an unstarted fix reservation", stageId: "proto-fix", activation: "proto-publish", reserved: true, stale: false },
  { name: "a retry tied with a legacy source", stageId: "proto-publish", legacy: true, stale: false },
] as const)("a tied start uses durable ordering for $name", testCase => {
  const { publishing, round, body } = terminalPrototype();
  publishing.state = "running";
  publishing.closedAt = null;
  if ("legacy" in testCase) delete round.source.attempt;
  if ("activation" in testCase && testCase.activation === "proto-publish") {
    const publisher = publishing.runs.find(run => run.stageId === "proto-publish")!.attempts[0]!;
    publisher.state = "failed";
    publisher.verdict = { status: "fail" };
    publisher.completedAt = round.createdAt;
    publishing.stages.find(stage => stage.id === "proto-publish")!.onFail = { to: "proto-fix", maxRounds: 2, onExhausted: "park" };
  }
  const run = publishing.runs.find(run => run.stageId === testCase.stageId)!;
  run.attempts.push({
    ...stageAttempt(2, 300),
    activatedBy: testCase.activation ? { stageId: testCase.activation, attempt: 1, edge: "fail" } : null,
    ...("historical" in testCase ? { historical: true } : {}),
    ...("reserved" in testCase ? { state: "pending" as const, startedAt: null, completedAt: null, verdict: null } : {}),
  });
  const answer = needsYouAnswer(body, null, now, "project-a", ports(body), { kinds: ["prototype"], full: true });
  expect(answer).toMatchObject({ count: 1, staleCount: Number(testCase.stale), rows: [{
    subject: { reviewId: round.id }, stale: testCase.stale,
    evidence: testCase.stale ? [{ code: "lane-moved-past", stale: true }] : [],
  }] });
});

test("the scoped read and board report keep delivery attention through a retry and a later delivered answer", async () => {
  const { task, publishing, round, body } = terminalPrototype();
  const decisionAt = prototypeTime(310);
  const delivery = { state: "failed" as const, clientMessageId: "saved-answer", conversationId: "seat", text: "Keep the compact layout",
    failingSince: decisionAt };
  round.decision = { chosen: [], answers: [{ questionId: "layout", options: [0] }], comment: "Keep the compact layout", at: decisionAt,
    decidedBy: { kind: "operator" }, delivery };
  publishing.runs.find(run => run.stageId === "proto-publish")!.attempts.push(stageAttempt(2, 390));
  const readAt = (now + 300) * 1000;
  const input = sources({
    board: async () => ({ ...body, tasks: withPrototypeReviewSummaries([task], new Map(), readAt),
      prototypeReviewNotices: prototypeReviewNotices([task], readAt) }),
    tasks: async () => [task],
    pipelines: async () => [publishing],
  });
  setSystemTime(new Date(readAt));
  try {
    const panel = () => readNeedsYou(task.project, { kinds: ["prototype"] }, "panel", input.readers);
    const report = () => readNeedsYou(task.project, {}, "stale-first", input.readers);
    const expectDeliveryAttention = async () => {
      // A saved answer waits on nobody, so its row counts in rowCount alone.
      const scoped = await panel();
      const boardReport = await report();
      expect(scoped).toMatchObject({ count: 0, rowCount: 1, staleCount: 0, rows: [{
        id: "prototype-delivery:round-a", since: decisionAt, stale: false, subject: { reviewId: round.id },
        target: { kind: "prototype", taskId: task.id, reviewId: round.id },
        evidence: [expect.stringMatching(/^undelivered:/)],
      }] });
      expect(boardReport).toMatchObject({ count: 0, rowCount: 1, staleCount: 0, rows: scoped.rows });
    };
    await expectDeliveryAttention();
    task.prototypeReviews!.push({
      ...round, id: "round-b", createdAt: prototypeTime(391), source: { ...round.source, attempt: 2 },
      publicationKey: "fixture-publication-next", inputDigest: "fixture-digest-next",
      decision: {
        chosen: [], answers: [{ questionId: "layout", options: [1] }], comment: "Use the spacious layout",
        at: prototypeTime(395), decidedBy: { kind: "operator" },
        delivery: { state: "sent", clientMessageId: "next-answer", conversationId: "seat", text: "Use the spacious layout" },
      },
    });
    await expectDeliveryAttention();
    for (const state of ["sent", "acknowledged"] as const) {
      round.decision.delivery = { ...delivery, state };
      expect(await panel()).toMatchObject({ count: 0, rows: [] });
      expect(await report()).toMatchObject({ count: 0, rows: [] });
    }
  } finally { setSystemTime(); }
});

test("a newer prototype retires the earlier pending round from the open rows", () => {
  const { task, publishing, round, body } = terminalPrototype();
  publishing.runs.find(run => run.stageId === "proto-publish")!.attempts.push(stageAttempt(2, 400));
  task.prototypeReviews!.push({
    ...round, id: "round-b", createdAt: prototypeTime(400), source: { ...round.source, attempt: 2 },
    publicationKey: "fixture-publication-next", inputDigest: "fixture-digest-next",
  });
  const answer = needsYouAnswer(body, null, now, "project-a", ports(body), { kinds: ["prototype"], full: true });
  expect(answer).toMatchObject({ count: 1, staleCount: 0, rows: [{ subject: { reviewId: "round-b" }, stale: false }] });
});

test("prototype evidence names a later decision without making a choice", () => {
  const body = fixture();
  const entry = needsYouEntries(body, null, now, "project-a").find(e => e.kind === "prototype")!;
  body.tasks[0]!.prototypeReviews = [
    { id: "round-a", source: { pipelineId: "decision", stageId: "design" } },
    { id: "round-b", source: {}, decision: { at, chosen: [1] } },
  ] as BoardTask["prototypeReviews"];
  const facts = needsYouEvidence(entry, ports(body));
  expect(facts).toMatchObject([{ code: "later-round-decided", stale: true }]);
});


test("a refreshing parent asks nothing while its semantic successor carries the decision", () => {
  const parent = lane("parent", "completed");
  parent.merge = { state: "refreshing", updatedAt: at } as Pipeline["merge"];
  const refresh = lane("refresh", "needs_decision");
  refresh.stateDetail = "src/example.ts:12 @@ -9,6 +9,7 @@ either resolution changes behaviour";
  const body = { files: [], pipelines: [parent, refresh], tasks: [] };
  const answer = needsYouAnswer(body, null, now, "project-a", ports(body));
  expect(answer.rows.map(row => row.kind)).toEqual(["lane-decision"]);
  expect(answer.rows[0]!.subject.pipelineId).toBe("refresh");
});

test("the report's bounded read finds stale rows beyond the first panel page", () => {
  const base = fixture();
  const body = { ...base, files: Array.from({ length: 60 }, (_, n) => file(`question-${n}`, { pendingQuestion: { kind: "question", toolUseId: `q-${n}`, askedAt: at, questions: [{ header: "Choose" }] }, ...(n === 59 ? { proc: "done" } : {}) })), pipelines: [], tasks: [] };
  const facts = { ...ports(), tasks: [], pipelines: [] };
  expect(needsYouAnswer(body, null, now, "project-a", facts).rows.some(r => r.stale)).toBe(false);
  const report = needsYouAnswer(body, null, now, "project-a", facts, {}, "stale-first");
  expect(report.rows[0]).toMatchObject({ id: "q-59", stale: true });
  expect(report.rowCount).toBe(60);
  expect(report.staleCount).toBe(1);
});

test("waits routed to the seat leave the operator's count and are counted for the seat", () => {
  const body = fixture();
  const ask = body.files.find(f => f.name === "ask")!;
  ask.attentionRoute = { key: "reason:operator-ask", owner: "seat", seat: "conversation_seat" };
  const decisionLane = body.pipelines[0]!;
  decisionLane.attentionRoute = { key: "lane:decision:lane-decision:none", owner: "seat", seat: "conversation_seat" };
  const answer = needsYouAnswer(body, decision, now, "project-a", ports(body));
  expect(answer.rows.some(r => r.kind === "ask")).toBe(false);
  expect(answer.rows.some(r => r.kind === "lane-decision")).toBe(false);
  expect(answer.routedToSeat).toBe(2);
  expect(answer.rowCount).toBe(needsYouAnswer(fixture(), decision, now, "project-a", ports()).rowCount - 2);
  /* A stamp drawn for another wait covers nothing. */
  ask.attentionRoute = { key: "reason:an-older-ask", owner: "seat", seat: "conversation_seat" };
  expect(needsYouAnswer(body, decision, now, "project-a", ports(body)).rows.some(r => r.kind === "ask")).toBe(true);
});

test("a wait the seat escalated to a decision form draws no row of its own and is not the seat's to count", () => {
  const body = fixture();
  const ask = body.files.find(f => f.name === "ask")!;
  const before = needsYouAnswer(body, decision, now, "project-a", ports(body));
  ask.attentionRoute = { key: "reason:operator-ask", owner: "form", seat: "conversation_seat", form: { taskId: "task-1", reviewId: "round-1" } };
  const answer = needsYouAnswer(body, decision, now, "project-a", ports(body));
  expect(answer.rows.some(r => r.kind === "ask")).toBe(false);
  expect(answer.rowCount).toBe(before.rowCount - 1);
  expect(answer.routedToSeat).toBeUndefined();
});

test("a reason Delegatus cleared is in the cleared list with its rule, and a restored one is not", () => {
  const body = fixture();
  const ask = body.files.find(f => f.name === "ask")!;
  const by = { kind: "system", rule: "operator-replied" } as const;
  ask.attentionDismissal = { at, by, reasonId: "operator-ask" };
  const record = { subject: ask.conversationId!, conversationId: ask.conversationId!, path: ask.path, at, by, reason: "ask" as const, reasonId: "operator-ask" };
  const answer = needsYouAnswer(body, decision, now, "project-a", { ...ports(body), dismissals: [record] });
  expect(answer.rows.some(r => r.kind === "ask")).toBe(false);
  expect(answer.cleared.find(r => r.kind === "ask")).toMatchObject({ cleared: { by }, undo: { kind: "conversation", reasonId: "operator-ask" } });
  delete ask.attentionDismissal;
  const restored = needsYouAnswer(body, decision, now, "project-a", { ...ports(body), dismissals: [{ ...record, restoredAt: at, restoredBy: { kind: "operator" } }] });
  expect(restored.rows.some(r => r.kind === "ask")).toBe(true);
  expect(restored.cleared.some(r => r.kind === "ask")).toBe(false);
});

/* Acceptance 2: an automatic clear usually follows its source going quiet
   (an answered ask is no longer raised). The record keeps what it hid, so
   the cleared list and the card still name the reason, who cleared it and
   Undo after the source stops raising it, and after a reload. */
test("a reason Delegatus cleared stays in the cleared list and on the card with Undo after its source stops raising it", () => {
  const body = fixture();
  const ask = body.files.find(f => f.name === "ask")!;
  const by = { kind: "system", rule: "operator-replied" } as const;
  const cleared = { reason: "ask" as const, raisedAt: now - 100, title: "ask", project: "project-a" };
  const record = { subject: ask.conversationId!, conversationId: ask.conversationId!, path: ask.path, at, by, reason: "ask" as const, reasonId: "operator-ask", cleared };
  /* The next projection: no ask any more, the record still on the file. */
  delete ask.operatorAsk;
  ask.attentionDismissal = { at, by, reasonId: "operator-ask", cleared };
  const answer = needsYouAnswer(body, decision, now, "project-a", { ...ports(body), dismissals: [record] });
  expect(answer.cleared.filter(r => r.kind === "ask")).toEqual([
    { id: "operator-ask", kind: "ask", title: "ask", taskId: null, cleared: { at, by, note: null }, undo: { kind: "conversation", conversationId: ask.conversationId } },
  ]);
  const card = conversationNeed(ask, now);
  expect(card?.cleared).toMatchObject({ by, need: { kind: "ask", key: "operator-ask" } });
  expect(conversationNeed(ask, now + SYSTEM_CLEAR_CARD_SECONDS + 200)).toBeNull();

  /* The conversation fell out of the projection altogether: the list keeps it by its own project. */
  const gone = { ...body, files: body.files.filter(f => f !== ask) };
  expect(needsYouAnswer(gone, decision, now, "project-a", { ...ports(gone), dismissals: [record] }).cleared.some(r => r.id === "operator-ask")).toBe(true);
  expect(needsYouAnswer(gone, decision, now, "project-b", { ...ports(gone), dismissals: [record] }).cleared.some(r => r.id === "operator-ask")).toBe(false);

  /* Brought back by the operator: it is no longer cleared anywhere. */
  delete ask.attentionDismissal;
  const restored = { ...record, restoredAt: at, restoredBy: { kind: "operator" } as const };
  expect(needsYouAnswer(body, decision, now, "project-a", { ...ports(body), dismissals: [restored] }).cleared.some(r => r.id === "operator-ask")).toBe(false);
  expect(conversationNeed(ask, now)).toBeNull();
});


test("a taskless round carries publishing-lane and earlier-seat facts from its notice", async () => {
  const { seatRoundNotice } = await import("@/lib/prototypeReview/model");
  const publishing = lane("published-lane", "closed");
  const notice = seatRoundNotice({ id: "round-seat", project: "project-a", title: "Choose a direction", createdAt: at,
    source: { conversationId: "earlier-seat", pipelineId: publishing.id, stageId: "review", attempt: 1 } });
  const body = { files: [], tasks: [], pipelines: [publishing], seatDecisions: [notice] };
  const evidence = { tasks: [], pipelines: [publishing], dismissals: [], admissions: [], reports: null, unavailable: [], seatConversationId: "current-seat" };
  const answer = needsYouAnswer(body, null, now, "project-a", evidence, { kinds: ["prototype"], full: true });
  expect(answer.rows).toHaveLength(1);
  expect(answer.rows[0]).toMatchObject({ stale: true, subject: { reviewId: "round-seat" } });
  expect(answer.rows[0]!.evidence).toContainEqual(expect.objectContaining({ code: "lane-moved-past", stale: true }));
  expect(answer.rows[0]!.evidence).toContainEqual(expect.objectContaining({ code: "earlier-seat", stale: false }));
  const current = needsYouAnswer({ ...body, pipelines: [] }, null, now, "project-a", { ...evidence, pipelines: [], seatConversationId: "earlier-seat" });
  expect(current.rows[0]!.stale).toBe(false);
  expect(current.rows[0]!.evidence).toEqual([]);
});
