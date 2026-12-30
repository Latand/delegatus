import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import type { Pipeline } from "@/lib/pipelines/types";
import { learnedRulesForLaunchProfile } from "./roleLaunch";
import { confirmMemoryDelivery } from "./deliveryLedger";
import { lessonRequest, roleMemoryCollection } from "./roleStore";
import { leaveLessonForSeat, lessonRequestForReport } from "./roleStage";
import { ROLLOUT_FILE } from "./rollout";
import { lessonObservations } from "./lessonObservations";

const prior = process.env.LLV_STATE_DIR;
const project = "observed", roleId = "builder";
const first = "conversation_first", second = "conversation_fix";
const now = Date.parse("2026-12-30T00:00:00Z");
const text = "Check the restored ledger before accepting a second handover.";
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "role-observations-"));
  process.env.LLV_STATE_DIR = dir;
});
afterEach(() => {
  if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
  fs.rmSync(dir, { recursive: true, force: true });
});
function history() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE history_inputs(collection TEXT,row_key TEXT,project TEXT,PRIMARY KEY(collection,row_key));
    CREATE TABLE history_pending(collection TEXT,row_key TEXT, PRIMARY KEY(collection,row_key));
    CREATE TABLE history_attempts(collection TEXT,row_key TEXT,stageId TEXT,n INTEGER,historical INTEGER,conversationId TEXT,startedMs INTEGER,state TEXT);
    CREATE INDEX history_started ON history_attempts(startedMs,collection,row_key);
    CREATE TABLE state_rows(collection TEXT,row_key TEXT,value_json TEXT,PRIMARY KEY(collection,row_key));`);
  let n = 0;
  const seed = (task: string | null, mode: string, input = project) => {
    const id = "lane-" + ++n;
    const collection = mode === "archive" ? "pipelines_archive" : "pipelines";
    if (mode === "stale") db.query("INSERT INTO history_pending VALUES(?,?)").run(collection, id);
    const started = mode === "old" ? now - 9 * 86_400_000 : now - n;
    const request = { kind: "request", project: mode === "wrong-project" ? "other" : input, pipelineId: id, taskId: task, stageId: "build", attempt: 1,
      roleId, conversationId: first, ruleIds: mode === "rule" ? ["fixture"] : [], none: mode === "none" ? "Reason deliberately kept private." : null,
      ...(mode === "rewrite" ? { rewrote: "fixture" } : {}), ...(mode === "problem" ? { problem: { statement: "private" } } : {}) };
    db.query("INSERT INTO history_inputs VALUES(?,?,?)").run(collection,id,input);
    db.query("INSERT INTO history_attempts VALUES(?,?,?,?,?,?,?,?)").run(collection,id,"build",1,Number(mode === "historical"),
      mode === "wrong-caller" ? second : first, started, mode === "running" ? "running" : "passed");
    db.query("INSERT INTO state_rows VALUES(?,?,?)").run("role_memory","q:" + id + ":build:1",JSON.stringify(request));
  };
  return { db, seed };
}

test("an unanswered settled request is independently observable, even when the agent made no call", () => {
  const { db, seed } = history();
  try {
    seed("one", "missed"); seed("one", "missed"); seed("one", "none");
    seed("two", "rule"); seed("three", "rewrite"); seed("four", "problem"); seed("five", "none");
    seed("six", "archive"); seed("started", "running"); seed(null, "missed");
    seed("foreign", "missed", "other"); seed("wrong", "wrong-project"); seed("wrong", "wrong-caller");
    seed("stale", "stale"); seed("past", "old"); seed("old-generation", "historical");
    const report = lessonObservations(db, project, now).summary;
    expect(report).toMatchObject({ answered: 5, unanswered: 3, unresolved: 2, unassigned: 1, measuredTasks: 6, missedTasks: 2, clipped: false });
    expect(report.missedTaskRate).toBeCloseTo(2 / 6);
    expect(JSON.stringify(report)).not.toContain("private");
    expect(JSON.stringify(report)).not.toContain("conversation_");
    expect(lessonObservations(db, "empty", now).summary.missedTaskRate).toBeNull();
  } finally { db.close(); }
});

test("the project sample stays bounded and a pending turn cannot count as a success or failure", () => {
  const { db, seed } = history();
  try {
    for (let i = 0; i < 540; i++) seed("job-" + i, "running");
    expect(lessonObservations(db, project, now).summary).toMatchObject({ clipped: true, measuredTasks: 0, missedTasks: 0, unresolved: 512, missedTaskRate: null });
  } finally { db.close(); }
});

async function scenario(mode: string) {
  const id = leaveLessonForSeat({ project, conversationId: "conversation_seat" }, { lesson: { scope: "role", role: roleId,
    rule: text, why: "An earlier handover used an outdated result." } }).left[0].id;
  const lane = "sample", stageId = "build";
  for (const [n, conversationId] of [[1, first], [2, second]] as const) {
    if (mode === "unconfirmed" && n === 1) continue;
    if (mode === "changed" && n === 2) roleMemoryCollection()!.boundedPatch(3, tx => {
      const stored = tx.get("r:" + id);
      if (stored?.kind !== "rule") throw Error("missing rule");
      tx.put({ ...stored, rule: text + " Include the receiving device." });
    });
    let receipt;
    await learnedRulesForLaunchProfile({ learnedRules: { project, roleId } }, {
      engine: "codex", conversationId, cwd: dir, home: dir, nativeMemoryEnabled: false, attempt: { pipelineId: lane, stageId, attempt: n },
    }, value => { receipt = value; });
    await confirmMemoryDelivery(receipt);
  }
  if (mode === "legacy") fs.writeFileSync(path.join(dir, ROLLOUT_FILE), JSON.stringify({ version: 1, blockTemporary: true, legacySelection: true }));
  const build = { n: 1, state: "passed", conversationId: first, effectiveRole: { roleId } };
  const review = { n: 1, state: "failed", conversationId: mode === "same-author" ? first : "conversation_judge",
    effectiveRole: { roleId: "reviewer" }, activatedBy: { stageId, attempt: 1, edge: "pass" },
    verdict: { status: "fail", rankedFindings: [{ severity: "P1", text: mode === "weak" ? "Check the display." : "The restored ledger was never inspected before the second handover." }] } };
  const fix = { n: 2, state: "running", conversationId: second, effectiveRole: { roleId }, activatedBy: { stageId: "review", attempt: 1, edge: "fail" } };
  const pipeline = { id: lane, taskIds: ["example"], project, stages: [{ id: stageId, kind: "run" }, { id: "review", kind: "run", onFail: { to: stageId } }],
    runs: [{ stageId, attempts: [build, fix] }, { stageId: "review", attempts: [review] }] } as unknown as Pipeline;
  const prompt = lessonRequestForReport(pipeline, stageId, 2, second, new Date(now).toISOString())!;
  return { id, prompt, row: lessonRequest(lane, stageId, 2)! };
}

test("the server finds a possible missed check from the rejected work, before the fixer answers", async () => {
  const { id, prompt, row } = await scenario("match");
  expect(prompt[0]).toContain("leave_lesson");
  expect(prompt.join(" ")).toContain(id);
  expect(row.reviewChecks).toMatchObject({ stageId: "review", attempt: 1, workerStageId: "build", workerAttempt: 1,
    matches: [{ id, hash: createHash("sha256").update(text).digest("hex"), finding: 1 }] });
  expect(JSON.stringify(row.reviewChecks)).not.toContain("ledger");
  expect(row.repeated).toBeUndefined();
  expect(row.markHashes).toBeUndefined();
  expect(roleMemoryCollection()!.get("r:" + id)).toMatchObject({ state: "active", rule: text });
});
test.each(["unconfirmed", "weak", "same-author", "legacy", "changed"])("review comparison ignores unsupported evidence (%s)", async mode => {
  const { id, prompt, row } = await scenario(mode);
  expect(row.reviewChecks).toBeUndefined();
  expect(prompt.join(" ")).not.toContain(id);
});

test("a real curator read sees the review reference even without a closing answer and drops a stale wording", async () => {
  const { buildPipeline, savePipelines } = await import("@/lib/pipelines/store");
  const { claimPass } = await import("./curation/store");
  const { readCuration } = await import("./curation/read");
  const { id } = await scenario("match");
  const end = new Date(now).toISOString();
  const role = { roleId: "builder" as const, engine: "codex" as const, model: null, effort: null, access: "read-write" as const, promptScaffold: "test" };
  const lane = buildPipeline({ id: "sample", task: "Review a fixture", project, repoDir: dir, srcPath: null,
    srcConversationId: null, now: end, stages: [{ id: "build", kind: "run", prompt: "Verify the handover.", role: { roleId: "builder" }, effectiveRole: role, next: null }] });
  lane.state = "running";
  for (const [n, conversationId] of [[1, first], [2, second]] as const) lane.runs[0]!.attempts.push({
    n, state: "passed", effectiveRole: role, launchId: null, conversationId, sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: end, completedAt: end, input: null, activatedBy: null, output: null, verdict: null, error: null,
  });
  savePipelines([lane]);
  const pass = claimPass({ project, repoDir: dir, now })!;
  const scope = "role:" + project + ":builder";
  const read = () => readCuration(pass, scope, undefined, now + 1000);
  const page = await read();
  expect(page).toMatchObject({ lessonStats: { measuredTasks: 1, missedTasks: 1 },
    reviewCandidates: [{ id, sources: [{ pipelineId: "sample", stageId: "review", attempt: 1, finding: 1 }] }] });
  const memory = roleMemoryCollection()!;
  memory.boundedPatch(3, tx => {
    const row = tx.get("r:" + id);
    if (row?.kind !== "rule") throw Error("missing test rule");
    tx.put({ ...row, rule: "Read the updated receipt before approving another handover." });
  });
  expect(await read()).not.toHaveProperty("reviewCandidates");
});
