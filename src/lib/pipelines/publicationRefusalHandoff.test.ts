import { expect, test, fs, path, tickPipelines, rawPatchPipeline, realExec } from "./engine.fixture";
import { current, fixture, isolatePublicationGit } from "./publicationRecovery.fixture";
import { publicationFailurePhase } from "./publicationHistory";
import { pipelineRevision } from "./store";

isolatePublicationGit();

const producerOnly = [{ id: "build", kind: "run", role: { roleId: "builder" }, access: "read-write", prompt: "Build", next: null }];
const preexisting = Array.from({ length: 17 }, (_, n) => [
  `PRE-EXISTING src/old-${n}.test.ts: suite > known failure ${n} (base: FAIL; head: FAIL; non-blocking note)`,
  `  Base diagnostic src/old-${n}.test.ts: expected ${n} to equal ${n + 1} on the merge base of this branch`,
  `  Diagnostic src/old-${n}.test.ts: expected ${n} to equal ${n + 1} on the accepted head of this branch`,
].join("\n"));

/** The comparator's own order: NEW, then PRE-EXISTING, then FLAKY. */
function refusal(fresh: string[], flaky: string[] = [], phase = "touched tests"): string {
  return ["pre-push: eslint", "pre-push: eslint: passed in 12 s", `pre-push: ${phase}`, "touched-tests: head: 18 files",
    ...fresh, ...preexisting, ...flaky,
    "touched-tests: timing 61000ms wall; 900ms CPU admission; 60100ms execution",
    `touched-tests: ${fresh.length} new failures, 17 pre-existing failures, 0 fixed, 0 removed/skipped, ${flaky.length} flaky`,
    `pre-push: ${phase}: failed (1)`, "pre-push: stopped after the first failed check"].join("\n");
}

const runnerError = (name: string) => `NEW src/${name}.test.ts: <runner error> ${name} report is missing: ENOENT at the retention guard`;
const assertion = (name: string) => `NEW src/${name}.test.ts: suite > ${name} keeps its record\n  Diagnostic src/${name}.test.ts: ${name} expected 3 rows and received 2`;
const intermittent = `FLAKY src/clock.test.ts: suite > clock settles\n  Diagnostic src/clock.test.ts: clock settled after 5001ms`;

async function refusedLane(output: string, repairTurn = false) {
  const f = await fixture(undefined, producerOnly);
  try {
    let clock = Date.parse(f.h.ports.now());
    f.h.ports.now = () => new Date(clock).toISOString();
    const sent: string[] = [];
    if (repairTurn) f.h.ports.resumeSeveredTurn = async input => { sent.push(input.text); return true; };
    const printed = path.join(f.root, "refusal.txt");
    fs.writeFileSync(printed, output);
    fs.writeFileSync(path.join(f.hooks, "pre-push"), `#!/bin/sh\ncat '${printed}' >&2\nexit 1\n`, { mode: 0o700 });
    await f.commit("accepted implementation");
    await f.finish();
    return { ...f, sent, print: (text: string) => fs.writeFileSync(printed, text), advance: (ms: number) => { clock += ms; } };
  } catch (error) { f.close(); throw error; }
}

const record = () => current().delivery!.operation!.result!.failure!.outputTail;
/** What the attempt received: its prompt and the exact files that prompt names. */
function received(prompt: string): string {
  const files = [...prompt.matchAll(/^Full .+ file: (.+)$/gm)].map(match => fs.readFileSync(match[1]!, "utf8"));
  return [prompt, ...files].join("\n");
}

test("a clipped refusal names its NEW runner error and FLAKY case in the record and in the next attempt's prompt", async () => {
  const output = refusal([runnerError("catalog")], [intermittent]);
  expect(output.length).toBeGreaterThan(4000);
  const f = await refusedLane(output);
  try {
    for (const text of [record(), current().stateDetail!]) {
      expect(text).toContain(runnerError("catalog"));
      expect(text).toContain("FLAKY src/clock.test.ts: suite > clock settles");
      expect(text).toContain("clock settled after 5001ms");
    }
    expect(record().length).toBeLessThanOrEqual(4000);
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    expect(f.h.spawnInputs).toHaveLength(2);
    const text = received(f.h.spawnInputs[1]!.prompt);
    expect(text).toContain(runnerError("catalog"));
    expect(text).toContain(intermittent);
  } finally { f.close(); }
});

test("the next attempt receives the second refusal in full and none of the first", async () => {
  const f = await refusedLane(refusal([assertion("first")]));
  try {
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    expect(received(f.h.spawnInputs[1]!.prompt)).toContain(assertion("first"));
    f.advance(1_000);
    f.print(refusal([assertion("second"), runnerError("third")]));
    await f.commit("first repair"); await f.finish(2);
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    expect(f.h.spawnInputs).toHaveLength(3);
    const text = received(f.h.spawnInputs[2]!.prompt);
    expect(text).toContain(assertion("second"));
    expect(text).toContain(runnerError("third"));
    expect(text).not.toContain("src/first.test.ts");
    expect(text).toContain("Publication repair round 2 of 2");
    expect(text).not.toContain("Publication repair round 1 of 2");
  } finally { f.close(); }
});

test("a refusal after the producer's repair turn replaces the one that turn answered", async () => {
  const f = await refusedLane(refusal([assertion("first")]), true);
  try {
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toContain(assertion("first"));
    f.print(refusal([assertion("second")]));
    // The repair turn leaves its work for the controller to commit.
    fs.writeFileSync(path.join(f.lane(), "file.txt"), "repair turn\n"); f.advance(1_000);
    f.h.durableTurns.set("/codex/stage-1.jsonl", { turn: "terminal", message: { text: "repair completed", ts: Date.parse(f.h.ports.now()) },
      lastRecordAt: Date.parse(f.h.ports.now()) });
    for (let n = 0; n < 4; n++) await tickPipelines([], f.h.ports);
    expect(f.h.spawnInputs).toHaveLength(2);
    const text = received(f.h.spawnInputs[1]!.prompt);
    expect(text).toContain(assertion("second"));
    expect(text).not.toContain("src/first.test.ts");
  } finally { f.close(); }
});

test("a controller restarted between the refusal and the next attempt hands over the full text", async () => {
  const long = Array.from({ length: 60 }, (_, n) => assertion(`case-${n}`));
  const f = await refusedLane(refusal(long, [intermittent]));
  try {
    const lane = current();
    expect(lane.state).toBe("needs_decision");
    const child = await realExec(process.execPath, ["-e", `
      const { defaultPipelinePorts, patchPipeline } = await import("./src/lib/pipelines/engine");
      const { registerPipelineTick } = await import("./src/lib/pipelines/controllerSignal");
      registerPipelineTick(async () => {});
      const ports = { ...defaultPipelinePorts(), now: () => ${JSON.stringify(f.h.ports.now())},
        conversationAgentActive: async () => false, publicationRepairProducerGone: async () => true,
        conversationTurnInterrupted: async () => "dead", conversationDeliveryOutstanding: () => false,
        durableTurnEvidence: async () => null };
      const answer = await patchPipeline(${JSON.stringify(lane.id)}, { action: "retry-stage" }, ports);
      console.log(JSON.stringify({ error: answer.error ?? null }));
    `], process.cwd(), process.env, { timeoutMs: 30_000 });
    expect(child.code, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim().split("\n").at(-1)!)).toEqual({ error: null });
    expect(current().runs[0]!.attempts).toHaveLength(2);
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    const text = received(f.h.spawnInputs[1]!.prompt);
    for (const block of [...long, intermittent]) expect(text).toContain(block);
  } finally { f.close(); }
});

test("a repair turn too long for one message receives the full text as a file in its worktree", async () => {
  const long = Array.from({ length: 400 }, (_, n) => assertion(`case-${n}`));
  const f = await refusedLane(refusal(long), true);
  try {
    expect(f.sent).toHaveLength(1);
    expect(Buffer.byteLength(f.sent[0]!)).toBeLessThanOrEqual(32_000);
    const text = received(f.sent[0]!);
    for (const block of long) expect(text).toContain(block);
    expect(await f.git(f.lane(), "status", "--porcelain")).toBe("");
  } finally { f.close(); }
});

test("secrets inside a NEW block are redacted in the record, on disk and in the hand-over", async () => {
  const secret = ["gh", "p_", "a1B2".repeat(9)].join("");
  const address = ["person", "example.com"].join("@");
  const block = `NEW src/leak.test.ts: suite > leak keeps ${address} private\n  Diagnostic src/leak.test.ts: received ${secret} at ${process.env.HOME}/private/leak.ts`;
  const f = await refusedLane(refusal([block, ...Array.from({ length: 40 }, (_, n) => assertion(`case-${n}`))]));
  try {
    await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
    const prompt = received(f.h.spawnInputs[1]!.prompt);
    const artifacts = path.join(process.env.LLV_STATE_DIR!, "pipelines", current().id);
    const stored = fs.readdirSync(artifacts).filter(name => name.startsWith("publication-refusal-"))
      .map(name => fs.readFileSync(path.join(artifacts, name), "utf8"));
    expect(stored).toHaveLength(1);
    for (const text of [prompt, ...stored, JSON.stringify(current())]) {
      expect(text).toContain("src/leak.test.ts: suite > leak keeps");
      expect(text).not.toContain(secret);
      expect(text).not.toContain(address);
      expect(text).not.toContain(`${process.env.HOME}/private`);
    }
  } finally { f.close(); }
});

test("a privacy refusal keeps the text it had and reaches the repair turn", async () => {
  const report = ["PRIVACY GATE: FAIL", "known_value: 1", "src/work.ts:4 known_value"].join("\n");
  const f = await refusedLane(`pre-push: privacy\n${"scanned one blob\n".repeat(400)}${report}\npre-push: privacy: failed (1)`, true);
  try {
    expect(publicationFailurePhase({ outputTail: record() })).toBe("privacy");
    expect(record()).toContain(report);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toContain(report);
  } finally { f.close(); }
});

test("a privacy refusal beside NEW failures keeps both in the hand-over", async () => {
  const report = ["PRIVACY GATE: FAIL", "known_value: 1", "src/work.ts:4 known_value"].join("\n");
  const f = await refusedLane(`pre-push: privacy\n${report}\npre-push: privacy: failed (1)\n${refusal([runnerError("catalog")])}`, true);
  try {
    expect(publicationFailurePhase({ outputTail: record() })).toBe("privacy");
    expect(record()).toContain(runnerError("catalog"));
    expect(received(f.sent[0]!)).toContain(report);
    expect(received(f.sent[0]!)).toContain(runnerError("catalog"));
  } finally { f.close(); }
});

test("retry-stage after an unreachable producer hands over the refusal that is newest, whatever its phase", async () => {
  const f = await refusedLane(refusal([assertion("first")]), true);
  try {
    // The repair delivery fails; the operator then grants a push that privacy refuses.
    f.h.ports.stageRepairDelivery = async () => ({ operationId: null, state: "failed", safeToReplace: true });
    f.h.ports.publicationRepairProducerGone = async () => true;
    f.h.ports.conversationTurnInterrupted = async () => "dead";
    f.advance(21 * 60_000);
    f.print("pre-push: privacy\nPRIVACY GATE: FAIL\nknown_value: 1\nsrc/work.ts:9 second refusal\npre-push: privacy: failed (1)");
    await tickPipelines([], f.h.ports);
    expect(current().state).toBe("needs_decision");
    expect((await rawPatchPipeline(current().id, { action: "publish" }, f.h.ports)).error).toBeUndefined();
    for (let n = 0; n < 3; n++) await tickPipelines([], f.h.ports);
    expect(current().state).toBe("needs_decision");
    expect((await rawPatchPipeline(current().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
    const input = current().runs[0]!.attempts.at(-1)!.input ?? current().cursor!.input!;
    expect(input).toContain("src/work.ts:9 second refusal");
    expect(input).not.toContain("src/first.test.ts");
  } finally { f.close(); }
});

type Lane = Awaited<ReturnType<typeof refusedLane>>;
async function answered(f: Lane, answer: string) {
  const lane = current(), attempt = lane.runs[0]!.attempts.at(-1)!;
  const result = await rawPatchPipeline(lane.id, { action: "resolve-decision", clientRequestId: `answer-${attempt.n}`, answer,
    expectedStageId: "build", expectedAttempt: attempt.n, expectedRevision: pipelineRevision(lane) }, f.h.ports, { kind: "operator" });
  expect(result.error).toBeUndefined();
  return launched(f);
}
/** Runs the pending attempt and answers what it received. */
async function launched(f: Lane) {
  const before = f.h.spawnInputs.length;
  await tickPipelines([], f.h.ports); await tickPipelines([], f.h.ports);
  expect(f.h.spawnInputs).toHaveLength(before + 1);
  return received(f.h.spawnInputs.at(-1)!.prompt);
}
async function refusedAgain(f: Lane, output: string, n: number) {
  f.advance(1_000);
  f.print(output);
  await f.commit(`repair ${n}`); await f.finish(n);
}

test("an operator's answer to a repair attempt reaches the attempt that repairs the next refusal", async () => {
  const f = await refusedLane(refusal([assertion("first")]));
  try {
    await launched(f);
    f.advance(1_000);
    await tickPipelines([f.h.finish("/codex/stage-2.jsonl", "needs_decision", "Which format governs?")], f.h.ports);
    const third = await answered(f, "ANSWER-FORMAT-B");
    // That attempt still works on the first refusal.
    expect(third).toContain("ANSWER-FORMAT-B");
    expect(third).toContain(assertion("first"));
    await refusedAgain(f, refusal([assertion("second")]), 3);
    const fourth = await launched(f);
    expect(fourth).toContain("ANSWER-FORMAT-B");
    expect(fourth).toContain(assertion("second"));
    expect(fourth).not.toContain("src/first.test.ts");
  } finally { f.close(); }
});

test("answering a parked refusal hands over every NEW and FLAKY failure, and a later refusal replaces it but keeps the answer", async () => {
  const long = Array.from({ length: 200 }, (_, n) => assertion(`case-${n}`));
  const f = await refusedLane(refusal(long, [intermittent]));
  try {
    expect(current().state).toBe("needs_decision");
    const second = await answered(f, "ANSWER-FIX-HERE");
    for (const block of [...long, intermittent]) expect(second).toContain(block);
    expect(second).toContain("ANSWER-FIX-HERE");
    // The lane record keeps the bounded question.
    expect(current().decisionAnswers!.at(-1)!.question.length).toBeLessThan(6_000);
    await refusedAgain(f, refusal([assertion("later")]), 2);
    const third = await launched(f);
    expect(third).toContain(assertion("later"));
    expect(third).toContain("ANSWER-FIX-HERE");
    expect(third).not.toContain("src/case-");
  } finally { f.close(); }
});

test("an answer after both producer repairs are spent carries the newest refusal and no older one", async () => {
  const third = Array.from({ length: 150 }, (_, n) => assertion(`third-${n}`));
  const f = await refusedLane(refusal([assertion("first")]));
  try {
    await launched(f);
    await refusedAgain(f, refusal([assertion("second")]), 2);
    await launched(f);
    await refusedAgain(f, refusal(third, [intermittent]), 3);
    await tickPipelines([], f.h.ports);
    expect((await rawPatchPipeline(current().id, { action: "retry-stage" }, f.h.ports)).error).toContain("exhausted");
    const text = await answered(f, "ANSWER-CONTINUE");
    for (const block of [...third, intermittent]) expect(text).toContain(block);
    expect(text).toContain("ANSWER-CONTINUE");
    for (const old of ["src/first.test.ts", "src/second.test.ts"]) expect(text).not.toContain(old);
  } finally { f.close(); }
});

test.each(["fatal: ROOT-CAUSE", "remote: ROOT-CAUSE", "To equal: ROOT-CAUSE", "(fail) ROOT-CAUSE", "error: failed to push ROOT-CAUSE",
  "  To equal: ROOT-CAUSE", "  (fail) ROOT-CAUSE", "  pre-push: ROOT-CAUSE", "pre-push: ROOT-CAUSE"])("a diagnostic that continues with %p reaches the next attempt whole", async line => {
  const block = `${line}\n  at AFTER-MARK\n${"stack frame\n".repeat(400)}  END-MARK`;
  const f = await refusedLane(refusal([`NEW src/m.test.ts: suite > m\n  Diagnostic src/m.test.ts: git exited 128\n${block}`]));
  try {
    expect(await launched(f)).toContain(block);
  } finally { f.close(); }
});
