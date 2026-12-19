import { expect, test } from "bun:test";
import { engineModule, tickPipelines, loadPipelines, savePipelines, finishReported } from "./engine.fixture";
import { fixture, unsafeSummary } from "./stagePullRequest.fixture";

// A stage whose stage_report never arrived settles from its transcript. That
// final message is internal prose and may name local evidence paths.
const evidencePath = unsafeSummary.split("Evidence: ")[1]!;
const finalMessage = `Transcript detail.\n[Evidence](${evidencePath}/proof.md)`;
const subject = "Bound the widget cache";
const description = "Keep at most 64 entries and evict the oldest first.";
const neutralSummary = "Implementation completed; see the committed changes and checks.";
const PARKED_DETAIL = "publishing the passed stage: pull request publication privacy gate refused body [redacted]: staticSensitiveClasses (absolute-path)";

type Fixture = Awaited<ReturnType<typeof fixture>>;

function instrument(f: Fixture) {
  const counts = { sends: 0, pushes: 0 };
  f.h.ports.resumeSeveredTurn = async () => { counts.sends++; return false; };
  const exec = f.h.ports.exec;
  f.h.ports.exec = (...input) => {
    if (input[0] === "git" && input[1][0] === "push") counts.pushes++;
    return exec(...input);
  };
  return counts;
}

/** The stage commits its own work with an ordinary message and trailer. */
async function commitWork(f: Fixture, body = description) {
  await f.git(f.worktree, "commit", "--allow-empty", "-m", subject, "-m", body,
    "-m", "Reviewed-by: fixture reviewer\nChange-Id: fixture-change");
}

const read = (f: Fixture) => loadPipelines().find(lane => lane.id === f.id)!;
const created = (f: Fixture) => f.calls.filter(call => call[0] === "pr" && call[1] === "create");
const titleOf = (call: string[]) => call[call.indexOf("--title") + 1];

function expectRecovered(f: Fixture, accepted: string, counts: { sends: number; pushes: number }) {
  const lane = read(f);
  expect(lane.cursor?.stageId, lane.stateDetail ?? undefined).toBe("review");
  expect(lane.lastPassedCommit).toBe(accepted);
  expect(lane.publishedCommit).toBe(accepted);
  expect(lane.delivery?.target.pr).toBe(17);
  expect(lane.runs[0]!.attempts).toHaveLength(1);
  expect(lane.runs[0]!.attempts[0]!.report).toBeFalsy();
  expect(counts.sends).toBe(0);
  expect(counts.pushes).toBe(1);
  expect(created(f)).toHaveLength(1);
}

test.each(["codex", "claude"] as const)("a passed %s stage without a report opens its PR from the task and commit", async engine => {
  const f = await fixture(undefined, false, engine);
  try {
    const counts = instrument(f);
    await commitWork(f);
    f.h.setConversationActive(false);
    f.setExpectedBody(`${subject}\n\n${description}`);
    const entry = finishReported(f.h, "/codex/stage-1.jsonl", "pass", finalMessage);
    await tickPipelines([{ ...entry, engine, fmt: engine }], f.h.ports);
    const lane = read(f);
    expect(lane.runs[0]!.attempts[0]!.effectiveRole.engine).toBe(engine);
    expect(lane.runs[0]!.attempts[0]!.output).toContain(finalMessage);
    expectRecovered(f, lane.lastPassedCommit, counts);
    expect(titleOf(created(f)[0]!)).toBe("stage-pr");
    expect(f.body().includes(evidencePath)).toBe(false);
  } finally { f.close(); }
});

test("a non-English task takes its PR title from the commit, never from the transcript", async () => {
  const f = await fixture("Обмежити кеш віджетів");
  try {
    const counts = instrument(f);
    await commitWork(f);
    f.h.setConversationActive(false);
    f.setExpectedBody(`${subject}\n\n${description}`);
    await tickPipelines([finishReported(f.h, "/codex/stage-1.jsonl", "pass", "Transcript detail.")], f.h.ports);
    expectRecovered(f, read(f).lastPassedCommit, counts);
    expect(titleOf(created(f)[0]!)).toBe(subject);
  } finally { f.close(); }
});

test("a commit message the publication check refuses falls back to the neutral body", async () => {
  const f = await fixture();
  try {
    const counts = instrument(f);
    await commitWork(f, unsafeSummary);
    f.h.setConversationActive(false);
    f.setExpectedBody(neutralSummary);
    await tickPipelines([finishReported(f.h, "/codex/stage-1.jsonl", "pass", finalMessage)], f.h.ports);
    expectRecovered(f, read(f).lastPassedCommit, counts);
    expect(f.body()).toBe(neutralSummary);
  } finally { f.close(); }
});

test.each(["retry-stage", "publish"] as const)("a lane parked by an older controller after a lost report recovers with %s", async action => {
  const f = await fixture();
  try {
    const counts = instrument(f);
    await commitWork(f);
    f.h.setConversationActive(false);
    // Publish the pass while the forge is down, then load the record an older
    // controller left: its transcript body was refused, both rewrite rounds
    // went unanswered and the summary-rewrite give-up parked the lane.
    f.setRefused();
    await tickPipelines([finishReported(f.h, "/codex/stage-1.jsonl", "pass", "Transcript detail.")], f.h.ports);
    const parked = read(f);
    const accepted = parked.lastPassedCommit;
    expect(parked.cursor).toMatchObject({ stageId: "build", state: "committing" });
    expect(parked.publishedCommit).toBe(accepted);
    // The refused create is the only forge write so far.
    expect(created(f)).toHaveLength(1);
    f.calls.length = 0;
    const build = parked.runs[0]!.attempts[0]!;
    expect(build.report).toBeFalsy();
    const detail = `${PARKED_DETAIL}; summary rewrite did not finish within ten minutes`;
    delete build.pullRequestInspection;
    delete parked.delivery!.pullRequestRefusal;
    // The rewrite give-up parked the lane without the attempt, so it stayed passed.
    build.state = "passed";
    build.output = finalMessage;
    build.error = detail;
    build.publicationTextRepair = { sha: accepted, stageId: "build", attempt: 1, rounds: 2, maxRounds: 2,
      state: "exhausted", part: "body", reportSeq: null, delivered: true, detail: PARKED_DETAIL, requestedAt: f.h.ports.now() };
    parked.delivery!.operation!.passedStage = false;
    parked.state = "needs_decision";
    parked.pausedState = null;
    parked.stateDetail = detail;
    savePipelines([parked]);
    f.setRefused(false);
    f.setExpectedBody(`${subject}\n\n${description}`);
    const request = action === "publish" ? { action, acceptedSha: accepted } as const : { action } as const;
    expect((await engineModule.patchPipeline(f.id, request, f.h.ports)).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    await tickPipelines([], f.h.ports);
    expectRecovered(f, accepted, counts);
    expect(read(f).runs.find(run => run.stageId === "review")?.attempts.map(attempt => attempt.n)).toEqual([1]);
  } finally { f.close(); }
});
