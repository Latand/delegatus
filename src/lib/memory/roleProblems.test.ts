import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as problems from "./roleProblems";
import { parseLessons } from "./roleStage";
import { ADMITTED_LESSONS, REFUSED_LESSONS } from "./lessonCases.fixture";
import { leaveLessons, lessonRequest, projectView, recordLessonRequest, roleMemoryCollection, newRuleId } from "./roleStore";
import { defaultSeatTickSources } from "@/lib/monitor/seatTickSources";
import { seatTickDecision, seatTickWakeCommit, seatTickWakeCommitPlan, seatTickSignalVersion } from "@/lib/monitor/seatTick";
import { seatTickWakePayload } from "@/lib/monitor/report";
import { seatTickStateForEpoch } from "@/lib/monitor/seatTickState";
import { runSeatTickCheck } from "@/lib/monitor/seatTickController";
import { input, NOW, PROJECT } from "@/lib/boardMaintenance/testFixture";
import { applyCuration, revertCuratorPass } from "./curation/apply";
import { claimPass, patchPass } from "./curation/store";
import { CURATION_INTERVAL_MS } from "./roleTypes";
import { drainFilesResponseWorker } from "@/lib/scanner/filesResponseWorker";
import { stopWorktreeSweepWorker } from "@/lib/pipelines/worktreeSweepWorker";
import { roleProblemRowKeys } from "./roleViewSource";

let root: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-memory-problems-"));
  process.env.LLV_STATE_DIR = root;
});
afterEach(async () => {
  // The production controller starts resident rule-report and disk-pressure workers.
  await drainFilesResponseWorker("role problems test teardown");
  await stopWorktreeSweepWorker();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
const problem = { statement: "The instructions and locale gate name different supported language sets.", evidence: "The locale gate lists six languages; the instructions list four." };
function report() {
  const source = { project: PROJECT, pipelineId: "problem-lane", stageId: "fix", attempt: 1, roleId: "builder", conversationId: "problem-conversation", fixRound: true };
  recordLessonRequest({ ...source, taskId: "problem-task", at: new Date(NOW).toISOString() });
  leaveLessons({ request: source, source, lessons: [], none: null, problem });
  return source;
}

test("a problem reaches the designated seat's agenda, retries until landing and survives seat succession", () => {
  const source = report();
  const sources = defaultSeatTickSources();
  const base = input();
  const signals = sources.memoryProblems!(PROJECT, [], base.seat);
  expect(signals).toHaveLength(1);
  expect(signals[0].label).toContain(problem.statement);
  expect(signals[0].label).toContain(problem.evidence);
  expect(signals[0].label).toContain("ask the operator");
  const decision = seatTickDecision({ ...base, signals });
  if (decision.verdict.kind !== "wake") throw Error(`problem must wake the designated seat: ${JSON.stringify(decision.verdict)}`);
  const payload = seatTickWakePayload({ project: PROJECT, items: decision.verdict.items, reasons: decision.verdict.reasons, signals, deferred: 0 });
  expect(payload.text).toContain(problem.statement);
  expect(payload.text).toContain(problem.evidence);
  // A refusal or uncertain send makes no delivery credit and keeps the row owed.
  expect(sources.memoryProblems!(PROJECT, [], base.seat)).toEqual(signals);
  const plan = seatTickWakeCommitPlan({ ...decision.verdict, items: [...payload.items] }, { fingerprint: base.changeFingerprint, eventsThrough: 0, frozenText: payload.text })!;
  const landed = seatTickWakeCommit(decision.state, plan, NOW);
  expect(sources.memoryProblems!(PROJECT, landed.itemsShown ?? [], base.seat)).toEqual([]);
  const rotated = seatTickStateForEpoch(landed, 2);
  expect(sources.memoryProblems!(PROJECT, rotated.itemsShown ?? [], base.seat)).toEqual([]);
  expect(lessonRequest(source.pipelineId, source.stageId, source.attempt)?.problemDeliveredAt).toBeTruthy();
  // Even after the generic agenda ledger trims this signal, its own row remembers delivery.
  expect(sources.memoryProblems!(PROJECT, [], base.seat)).toEqual([]);
  expect(problems.memoryProblemSignals("another-project", [])).toEqual([]);
});

test("the production controller credits a landed problem before losing the seat epoch", async () => {
  const source = report();
  const sources = defaultSeatTickSources();
  const base = input();
  const signals = sources.memoryProblems!(PROJECT, [], base.seat);
  const decision = seatTickDecision({ ...base, signals });
  if (decision.verdict.kind !== "wake") throw Error("wake expected");
  const plan = seatTickWakeCommitPlan(decision.verdict, { fingerprint: base.changeFingerprint, eventsThrough: 0 })!;
  const landed = seatTickWakeCommit(decision.state, plan, NOW);
  expect(lessonRequest(source.pipelineId, source.stageId, source.attempt)?.problemDeliveredAt).toBeUndefined();
  const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
  beginOrchestratorSeatIntent({ project: PROJECT, mandate: "coordinate", mode: "existing", clientRequestId: "problem-seat" });
  completeOrchestratorSeatIntent({ project: PROJECT, clientRequestId: "problem-seat", conversationId: base.seat!.conversationId, path: "fixture-transcript" });
  await runSeatTickCheck(PROJECT, {
    sources: { ...sources, now: () => NOW + 60_000 },
    readState: () => landed, writeState: () => {}, appendRecord: () => {},
    ensureCard: () => false, deliver: async () => { throw Error("no seat should receive a message"); },
    curation: null, maintenance: null,
  });
  expect(lessonRequest(source.pipelineId, source.stageId, source.attempt)?.problemDeliveredAt).toBeTruthy();
  expect(sources.memoryProblems!(PROJECT, [], base.seat)).toEqual([]);
});

test("the instrumental project reference belongs to project scope", () => {
  const rule = "Перед роботою з цим проєктом звіряйте порядок зразків.";
  expect(() => problems.assertGenericRule(rule, "project")).not.toThrow();
  expect(() => problems.assertGenericRule(rule, "machine")).toThrow(/machine rule must hold across projects/);
  expect(() => problems.assertGenericRule("Звіряйте порядок зразків перед роботою з кожним проєктом.", "machine")).not.toThrow();
});

test("statements about a file are steered to problem on Unix and Windows", () => {
  const paths = ["config/locales.js", ["", "workspace", "config", "locales.js"].join("/"), ["C:", "workspace", "config", "locales.js"].join("\\")];
  for (const file of paths) expect(() => problems.assertGenericRule(`${file} omits two languages from the translation picker.`, "project")).toThrow(/answer problem/);
});

test("leave_lesson accepts generic runtime and framework guidance while statements about a file remain guarded", () => {
  const rules = [
    "Before changing Node.js stream handling, test errors after the first write.",
    "Before changing Next.js route handling, test requests after the first response.",
  ];
  for (const [index, rule] of rules.entries()) {
    const parsed = parseLessons({ lesson: { scope: "role", rule, why: "A runtime boundary needs a repeatable validation check." } }, "builder");
    expect(parsed.lessons[0]?.rule).toBe(rule);
    const source = { project: PROJECT, pipelineId: `runtime-guidance-${index}`, stageId: "fix", attempt: 1, roleId: "builder", conversationId: `runtime-guidance-conversation-${index}`, fixRound: true };
    recordLessonRequest({ ...source, taskId: `runtime-guidance-task-${index}`, at: new Date(NOW).toISOString() });
    expect(leaveLessons({ request: source, source, ...parsed }).left).toHaveLength(1);
  }
  expect(() => parseLessons({ lesson: { scope: "role", rule: "The handler in config/locales.js changes language handling.", why: "A runtime boundary needs a repeatable validation check." } }, "builder")).toThrow(/answer problem/);
});

test("a statement about a capitalized component file is refused before the lesson request is consumed", () => {
  const source = { project: PROJECT, pipelineId: "capitalized-file", stageId: "fix", attempt: 1, roleId: "builder", conversationId: "capitalized-file-conversation", fixRound: true };
  recordLessonRequest({ ...source, taskId: "capitalized-file-task", at: new Date(NOW).toISOString() });
  expect(() => parseLessons({ lesson: { scope: "role", rule: "PaymentForm.tsx resets its submit handler on every render.", why: "The specific file contains a project implementation detail." } }, "builder")).toThrow(/answer problem/);
  expect(lessonRequest(source.pipelineId, source.stageId, source.attempt)?.ruleIds).toEqual([]);
  expect(lessonRequest(source.pipelineId, source.stageId, source.attempt)?.none).toBeNull();
});

test("a curator problem in machine scope belongs to its author's project and disappears when restored", () => {
  const source = { project: PROJECT, pipelineId: "old-lane", stageId: "build", attempt: 1, roleId: "builder", conversationId: "old-conversation", fixRound: false };
  const id = roleMemoryCollection(true)!.boundedPatch(4, tx => {
    const id = newRuleId(tx);
    tx.put({ kind: "rule", id, scope: "machine", rule: "A saved project fact that belongs on the seat agenda.", why: "The instructions disagree with a required gate.", hints: [], state: "archived", reason: "problem", problem, source, createdAt: new Date(NOW).toISOString(), changedAt: new Date(NOW).toISOString() });
    return id;
  });
  expect(problems.memoryProblemSignals(PROJECT, [])).toHaveLength(1);
  expect(problems.memoryProblemSignals("curating-another-project", [])).toEqual([]);
  const current = roleMemoryCollection()!.get(`r:${id}`);
  if (current?.kind !== "rule") throw Error("rule missing");
  roleMemoryCollection()!.boundedPatch(2, tx => tx.put({ ...current, state: "active", reason: undefined, problem: undefined }));
  expect(problems.memoryProblemSignals(PROJECT, [])).toEqual([]);
});

test("a new curator transfer after Undo is offered again even when the calls share a timestamp", () => {
  const source = { project: PROJECT, pipelineId: "repeat-lane", stageId: "build", attempt: 1, roleId: "builder", conversationId: "repeat-conversation", fixRound: false };
  const id = roleMemoryCollection(true)!.boundedPatch(4, tx => {
    const id = newRuleId(tx);
    tx.put({ kind: "rule", id, scope: "machine", rule: "The local instruction list disagrees with the required gate.", why: "The instructions omit two required locales.", hints: [], state: "active", source, createdAt: new Date(NOW).toISOString(), changedAt: new Date(NOW).toISOString() });
    tx.put({ kind: "scope", scope: "machine", revision: 1, active: [id], history: [] });
    return id;
  });
  const transfer = (pass: NonNullable<ReturnType<typeof claimPass>>) => {
    const row = roleMemoryCollection()!.get("s:machine");
    if (row?.kind !== "scope") throw Error("scope missing");
    applyCuration(pass, { scopes: [{ scope: "machine", revision: row.revision, order: [] }], problem: [{ id, ...problem, note: "This names a concrete project discrepancy." }] }, new Date(NOW + 1).toISOString());
  };
  const first = claimPass({ project: PROJECT, repoDir: root, now: NOW })!;
  transfer(first);
  const old = problems.memoryProblemSignals(PROJECT, []);
  const shown = old.map(signal => seatTickSignalVersion(signal, null));
  expect(problems.memoryProblemSignals(PROJECT, shown)).toEqual([]);
  patchPass(first.id, { state: "succeeded", endedAt: new Date(NOW + 2).toISOString() });
  revertCuratorPass(first.id, new Date(NOW + 3).toISOString());
  expect(problems.readMemoryProblem(PROJECT, old[0].id)).toBeNull();
  const second = claimPass({ project: PROJECT, repoDir: root, now: NOW + CURATION_INTERVAL_MS + 3 })!;
  transfer(second);
  expect(problems.memoryProblemSignals(PROJECT, shown)).toHaveLength(1);
  expect(problems.readMemoryProblem(PROJECT, old[0].id)).toBeNull();
});

test("a summarized problem points to a complete local report even after delivery", () => {
  const source = report();
  const signal = problems.memoryProblemSignals(PROJECT, [])[0];
  expect(problems.readMemoryProblem(PROJECT, signal.id)).toEqual(problem);
  expect(problems.readMemoryProblem("another-project", signal.id)).toBeNull();
  const item = { kind: "signal" as const, id: signal.id, label: "Long problem evidence ".repeat(250) };
  const payload = seatTickWakePayload({ project: PROJECT, items: [item], reasons: [{ kind: "interval", detail: "a problem is owed" }], signals: [], deferred: 0 });
  expect(payload.text).toContain(`seat_tick_settings verbose:true problemId=${signal.id}`);
  problems.memoryProblemSignals(PROJECT, [seatTickSignalVersion(signal, null)]);
  expect(lessonRequest(source.pipelineId, source.stageId, source.attempt)?.problemDeliveredAt).toBeTruthy();
  expect(problems.readMemoryProblem(PROJECT, signal.id)).toEqual(problem);
});

test("problem keys follow reports logged after the first read, in collection order, without rereading unchanged rules", () => {
  const first = report();
  const keys = roleProblemRowKeys();
  expect(keys).toEqual([`q:${first.pipelineId}:${first.stageId}:${first.attempt}`]);
  // Unlogged: a read that parsed every stored rule again would drop it.
  const db = new Database(path.join(root, "state.sqlite"));
  try {
    db.query("UPDATE state_rows SET value_json = json_remove(value_json, '$.problem') WHERE collection = 'role_memory' AND row_key = ?").run(keys[0]!);
  } finally { db.close(); }
  const second = { project: PROJECT, pipelineId: "problem-lane-two", stageId: "build", attempt: 2, roleId: "builder", conversationId: "problem-conversation-two", fixRound: false };
  recordLessonRequest({ ...second, taskId: "problem-task-two", at: new Date(NOW + 1).toISOString() });
  leaveLessons({ request: second, source: second, lessons: [], none: null, problem });
  expect(roleProblemRowKeys()).toEqual([keys[0], `q:${second.pipelineId}:${second.stageId}:${second.attempt}`]);
  // A request without a problem never enters the selection.
  const quiet = { ...second, pipelineId: "quiet-lane" };
  recordLessonRequest({ ...quiet, taskId: "quiet-task", at: new Date(NOW + 2).toISOString() });
  expect(roleProblemRowKeys()).toHaveLength(2);
});

const FAILED_FIRST = "One text message was refused above the bot's length limit; the document send then worked.";
const answer = (rule: string, scope: string) => parseLessons({ lesson: { scope, rule, why: FAILED_FIRST } }, "builder");
function closingRequest(lane: string) {
  const source = { project: PROJECT, pipelineId: lane, stageId: "build", attempt: 1, roleId: "builder", conversationId: `${lane}-conversation`, fixRound: false };
  recordLessonRequest({ ...source, taskId: `${lane}-task`, at: new Date(NOW).toISOString() });
  return source;
}

test.each(ADMITTED_LESSONS)("%s: a working way is stored as a stage's closing answer", (id, rule, scope) => {
  const source = closingRequest(`admitted-${id}`);
  expect(leaveLessons({ request: source, source, ...answer(rule, scope) }).left).toMatchObject([{ state: "active" }]);
});

test.each(REFUSED_LESSONS)("%s: stays refused", (_id, rule, scope, code) => {
  let refusal: unknown;
  try { answer(rule, scope); } catch (error) { refusal = error; }
  expect(refusal).toMatchObject({ code });
});

test("a statement about a script that opens with a noun is admitted and left to the curator", () => {
  expect(answer("Pre-push in scripts/local-gate.ts skips types for prose-only pushes.", "project").lessons).toHaveLength(1);
});

test("a curator rewrites a working lesson that names a script, and cannot turn it into a statement about the file", () => {
  const source = closingRequest("curated");
  const id = leaveLessons({ request: source, source, ...answer("Run heavy checks through scripts/gate-slot.sh so they get their own memory scope.", "project"), now: new Date(NOW).toISOString() }).left[0].id;
  const pass = claimPass({ project: PROJECT, repoDir: root, now: NOW + 10 })!;
  const scope = `project:${PROJECT}`;
  const rewrite = (rule: string) => {
    const row = roleMemoryCollection()!.get(`s:${scope}`);
    if (row?.kind !== "scope") throw Error("scope missing");
    applyCuration(pass, { scopes: [{ scope, revision: row.revision, order: [id] }], rewrite: [{ id, rule, note: "Names the wrapper every heavy check goes through." }] }, new Date(NOW + 20).toISOString());
  };
  const active = () => projectView(PROJECT).scopes.flatMap(entry => entry.active).map(entry => entry.rule);
  const before = active();
  expect(() => rewrite("scripts/gate-slot.sh gives each heavy check its own memory scope.")).toThrow("answer problem");
  expect(active()).toEqual(before);
  const better = "Run every heavy check, builds included, through scripts/gate-slot.sh.";
  rewrite(better);
  expect(active()).toEqual([better]);
});
