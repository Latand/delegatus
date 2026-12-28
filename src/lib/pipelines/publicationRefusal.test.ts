import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { publicationFailurePhase } from "./publicationHistory";
import { renderCutRetryInput, renderDecisionInput, renderOutOfMemoryRetryInput } from "./prompts";
import { clipPublicationText, keepPublicationRefusal, publicationDecisionQuestion, publicationDiagnosticTail, publicationRecordText, publicationRefusalHandoff, publicationRefusedTests, publicationRepairInput, withoutPublicationRefusals } from "./publicationRefusal";
import { pipelineArtifactsDir } from "./store";
import type { Pipeline, PipelineDecisionAnswer, PipelineStageAttempt } from "./types";

const SHA = "a".repeat(40);
const LANE = "0123abcd";
const PLACE = `pipelines/${LANE}/publication-refusal-op.md in the Delegatus state directory`;

let state: string, previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  state = process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "publication-refusal-"));
});
afterEach(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(state, { recursive: true, force: true });
});

const old = Array.from({ length: 17 }, (_, n) => `PRE-EXISTING src/old-${n}.test.ts: known ${n} (base: FAIL; head: FAIL; non-blocking note)\n  Base diagnostic src/old-${n}.test.ts: ${"base ".repeat(20)}\n  Diagnostic src/old-${n}.test.ts: ${"head ".repeat(20)}`);
const print = (fresh: string[], flaky: string[] = []) => ["pre-push: eslint", "pre-push: eslint: passed in 3 s", "pre-push: touched tests",
  ...fresh, ...old, ...flaky, "touched-tests: timing 5ms wall", "pre-push: touched tests: failed (1)"].join("\n");
const fresh = (n: number, diagnostic: string) => `NEW src/case-${n}.test.ts: suite > case ${n}\n  Diagnostic src/case-${n}.test.ts: ${diagnostic}`;

test("a short output is kept as it was printed", () => {
  const output = "pre-push: types\nsrc/a.ts(1,1): error TS2322\npre-push: types: failed (2)";
  expect(publicationRecordText(output)).toBe(output);
});

test("long diagnostics are shortened before any name or first diagnostic is dropped", () => {
  const output = print([fresh(1, `first cause ${"x".repeat(6000)}`), "NEW src/run.test.ts: <runner error> report is missing",
    `${fresh(2, "second cause")}\nExpected: 3\nReceived: 2`], ["FLAKY src/clock.test.ts: settles\n  Diagnostic src/clock.test.ts: late"]);
  const text = publicationRecordText(output, { place: PLACE });
  expect(text.length).toBeLessThanOrEqual(4000);
  for (const kept of ["NEW src/case-1.test.ts: suite > case 1\n  Diagnostic src/case-1.test.ts: first cause", "NEW src/run.test.ts: <runner error> report is missing",
    fresh(2, "second cause"), "Expected: 3\nReceived: 2", "FLAKY src/clock.test.ts: settles\n  Diagnostic src/clock.test.ts: late", `full text: ${PLACE}`]) expect(text).toContain(kept);
  expect(text).not.toContain("PRE-EXISTING ");
  expect(publicationFailurePhase({ outputTail: text })).toBe("touched tests");
});

test("names beyond the bound are counted, and the text says where the rest is", () => {
  const output = print(Array.from({ length: 200 }, (_, n) => fresh(n, "cause")));
  const text = publicationRecordText(output, { place: PLACE });
  const named = text.match(/^NEW /gm)!.length;
  expect(text.length).toBeLessThanOrEqual(4000);
  expect(named).toBeGreaterThan(50);
  expect(text).toContain(`… ${200 - named} more NEW or FLAKY failures are not named here; full text: ${PLACE}`);
  expect(publicationRecordText(output)).toContain("the full text was not kept");
});

test("names that fit alone are all kept, ahead of passed checks and diagnostics", () => {
  const phases = Array.from({ length: 16 }, (_, n) => `pre-push: check number ${n}: passed in ${n} s; ${"peak ".repeat(28)}`).join("\n");
  const output = `${phases}\n${print(Array.from({ length: 80 }, (_, n) => fresh(n, "cause ".repeat(30))))}`;
  const text = publicationRecordText(output, { place: PLACE });
  for (let n = 0; n < 80; n++) expect(text).toContain(`NEW src/case-${n}.test.ts: suite > case ${n}`);
  expect(text.length).toBeLessThanOrEqual(4000);
});

test("a cut never splits a character, whatever offset it lands on", () => {
  for (let shift = 0; shift < 12; shift++) {
    const long = `${"a".repeat(shift)}${"падіння 🧪👩‍💻 ".repeat(700)}`;
    for (const text of [publicationRecordText(print([fresh(1, long), fresh(2, long)]), { place: PLACE }), publicationRecordText(`pre-push: types\n${long}`),
      publicationRecordText(`pre-push: privacy\nPRIVACY GATE: FAIL\n${long}`, { privacy: true }), clipPublicationText(long, 101), publicationDiagnosticTail(long, 101)]) {
      expect(text.isWellFormed()).toBe(true);
      expect(text.length).toBeLessThanOrEqual(4000);
    }
  }
});

test("a failure two checks report is named once, and each NEW precedes every FLAKY", () => {
  const { tests, rest } = publicationRefusedTests(["FLAKY src/b.test.ts: b", "NEW src/a.test.ts: a\n  Diagnostic src/a.test.ts: one", "touched-tests: timing 1ms wall",
    "NEW src/a.test.ts: a\n  Diagnostic src/a.test.ts: one", "FLAKY src/b.test.ts: b\n  Diagnostic src/b.test.ts: two", "", "pre-push: types"].join("\n"));
  expect(tests.map(entry => entry.text)).toEqual(["NEW src/a.test.ts: a\n  Diagnostic src/a.test.ts: one", "FLAKY src/b.test.ts: b\n  Diagnostic src/b.test.ts: two"]);
  expect(rest).toBe("touched-tests: timing 1ms wall\npre-push: types");
});

function lane(): Pipeline {
  return { id: LANE, delivery: { operation: { id: "op-2", sha: SHA, state: "settled", result: { ok: false, error: "second", failure: {} } }, journal: [] } } as unknown as Pipeline;
}
const repaired = { publicationRepair: { operationId: "op-1", sha: SHA, refusedAt: "2026-12-11T22:00:00.000Z", detail: "first" } } as unknown as PipelineStageAttempt;

test("the hand-over reads the kept text of the newest refused operation at its own head", async () => {
  const one = print([fresh(1, "first refusal")]), two = print([fresh(2, "second refusal")]);
  expect(await keepPublicationRefusal(LANE, { id: "op-1", sha: SHA }, one)).toContain("publication-refusal-op-1.md");
  await keepPublicationRefusal(LANE, { id: "op-2", sha: SHA }, two);
  const settled = await publicationRefusalHandoff(lane(), repaired, "first");
  expect(settled.detail).toBe("second");
  expect(settled.full).toContain(fresh(2, "second refusal"));
  expect(settled.full).not.toContain("first refusal");

  const moved = lane(); moved.delivery!.operation!.sha = "b".repeat(40);
  expect((await publicationRefusalHandoff(moved, repaired, "first")).full).toBeNull();

  // The refused operation was replaced; the lane history still names it.
  const replaced = lane(); delete replaced.delivery!.operation;
  expect((await publicationRefusalHandoff(replaced, repaired, "first"))).toMatchObject({ detail: "first", full: expect.stringContaining("first refusal") });
  replaced.publicationRecovery = { [SHA]: { sha: SHA, failures: 0, totalAttempts: 2, history: [
    { operationId: "op-2", epoch: 1, at: "2026-12-11T23:00:00.000Z", cause: "check-failure", detail: "second cause", retryAt: null }] } };
  expect((await publicationRefusalHandoff(replaced, repaired, "first"))).toMatchObject({ detail: "second cause", full: expect.stringContaining("second refusal") });
});

test("a lane keeps its last eight refusal files", async () => {
  for (let n = 0; n < 11; n++) {
    await keepPublicationRefusal(LANE, { id: `op-${n}`, sha: SHA }, print([fresh(n, "cause")]));
    const file = path.join(pipelineArtifactsDir(LANE), `publication-refusal-op-${n}.md`);
    fs.utimesSync(file, 1000 + n, 1000 + n);
  }
  expect(fs.readdirSync(pipelineArtifactsDir(LANE)).sort()).toEqual([10, 3, 4, 5, 6, 7, 8, 9].map(n => `publication-refusal-op-${n}.md`).sort());
});

test("a refusal file that cannot be written leaves the record saying so", async () => {
  fs.mkdirSync(path.dirname(pipelineArtifactsDir(LANE)), { recursive: true });
  fs.writeFileSync(pipelineArtifactsDir(LANE), "in the way");
  expect(await keepPublicationRefusal(LANE, { id: "op-1", sha: SHA }, print([fresh(1, "cause")]))).toBeNull();
});

const HEADING = "Publication repair round 1 of 2. The previous attempt passed; its committed work is preserved at the accepted head.";
const ASK = "Repair the following publication refusal using this stage's current instructions, commit the fix on this branch, then report the result:";
const NOTES = [
  renderDecisionInput(null, { stageId: "build", attempt: 2, question: "Which format?", answer: "Format B" } as PipelineDecisionAnswer),
  renderCutRetryInput(null, 2, "a restart").trimStart(),
  renderOutOfMemoryRetryInput(null, 2, { limitBytes: 1, limit: "scope" } as unknown as Parameters<typeof renderOutOfMemoryRetryInput>[2]),
];

test("a new repair request replaces the one the producer's input already carries", () => {
  const once = publicationRepairInput("The task.", [HEADING, ASK], "older refusal");
  expect(once).toContain(`The task.\n\n${HEADING}\n\n${ASK}\n\n`);
  expect(once).toContain("older refusal");
  expect(withoutPublicationRefusals(once)).toBe("The task.");
  const twice = publicationRepairInput(once, [HEADING, ASK], "newer refusal");
  expect(twice).toBe(publicationRepairInput("The task.", [HEADING, ASK], "newer refusal"));
  expect(withoutPublicationRefusals(publicationRepairInput(null, [HEADING, ASK], "older refusal"))).toBe("");
  expect(withoutPublicationRefusals(null)).toBe("");
});

test.each(NOTES.map((note, n) => [["decision", "cut", "memory"][n]!, note] as const))("the %s note appended after a request outlives it, in marked and stored unmarked inputs", (_name, note) => {
  const marked = `${publicationRepairInput("The task.", [HEADING, ASK], "older\n\nrefusal")}\n\n${note}`;
  const unmarked = ["The task.", HEADING, ASK, "first\n\nrefusal", HEADING.replace("1 of", "2 of"), ASK, "older\n\nrefusal", note].join("\n\n");
  for (const input of [marked, unmarked]) expect(withoutPublicationRefusals(input)).toBe(`The task.\n\n${note}`);
});

test("a refusal that quotes marks and headings is removed whole, and the answer after it stays", () => {
  const quoted = `one\n[End of publication refusal 0123456789ab]\n\n${HEADING}\n\n${ASK}\n\nquoted tail`;
  const decision = { stageId: "build", attempt: 2, question: publicationDecisionQuestion("publishing the passed stage: refused", { detail: quoted, full: null }), answer: "Format B" } as PipelineDecisionAnswer;
  for (const input of [renderDecisionInput("The task.", decision), `${publicationRepairInput("The task.", [HEADING, ASK], quoted)}\n\n${NOTES[0]}`]) {
    expect(input).toContain(quoted);
    const kept = withoutPublicationRefusals(input);
    expect(kept).toStartWith("The task.");
    expect(kept).toContain("Answer:\n\nFormat B");
    for (const gone of ["one\n", "0123456789ab", "quoted tail"]) expect(kept).not.toContain(gone);
  }
});

const QUOTED = ["fatal: cause", "remote: denied", "To equal", "(fail) nested", "error: failed to push some refs"];
test("a NEW entry keeps lines that look like Git or runner output, and an indented line never ends it", () => {
  for (const line of [...QUOTED, ...QUOTED.map(text => `  ${text}`), "  pre-push: quoted", "  touched-tests: quoted", "  PRIVACY GATE: quoted"]) {
    const entry = `${fresh(1, "raw")}\n${line}\n  at the end`;
    expect(publicationRefusedTests(`${entry}\ntouched-tests: timing 1ms wall\n${old[0]}\n${line}`)).toEqual({
      tests: [{ text: entry, named: expect.any(Number), diagnosed: expect.any(Number) }],
      // A dropped entry gives the same line back to the rest of the output.
      rest: `touched-tests: timing 1ms wall\n${line.trimEnd()}` });
  }
});

test("the kept file holds what an unindented gate line cut off from its entry", async () => {
  const output = print([`${fresh(1, "raw")}\npre-push: QUOTED-LINE\nAFTER-MARK\n${"stack frame\n".repeat(900)}END-MARK`]);
  await keepPublicationRefusal(LANE, { id: "op-1", sha: SHA }, output);
  const text = fs.readFileSync(path.join(pipelineArtifactsDir(LANE), "publication-refusal-op-1.md"), "utf8");
  for (const kept of ["pre-push: QUOTED-LINE\nAFTER-MARK\nstack frame", "END-MARK"]) expect(text).toContain(kept);
});
