import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { ROLLOUT_FILE } from "../rollout";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { insertSeatRound } from "@/lib/prototypeReview/seatRounds";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import { retainRules, scopeChars } from "../roleConsolidate";
import { memoryProblemSignals } from "../roleProblems";
import { leaveCorrectionForRole, leaveLessonForSeat } from "../roleStage";
import { learnedRulesSnapshot, projectScope, projectView, restoreRule, revertRule, roleMemoryCollection, roleScope } from "../roleStore";
import { ROLE_MEMORY_BOUNDS, type RoleMemoryRule } from "../roleTypes";
import { applyCuration, revertCuratorPass, type CurationApply } from "./apply";
import { claimPass, curationCollection, patchPass, readPass } from "./store";

const PROJECT = "conflict-project", OTHER = "other-project", SCOPE = projectScope(PROJECT);
const ROLE_MEMORY_BOUND = ROLE_MEMORY_BOUNDS.project;
const START = Date.parse("2026-10-20T09:00:00.000Z"), DAY = 86_400_000;
const day = (n: number) => new Date(START + n * DAY).toISOString();
/** A call of the pass, minutes after the pass started on day 10. */
const at = (minute: number) => new Date(START + 10 * DAY + minute * 60_000).toISOString();
const why = "An earlier attempt followed the other instruction by mistake.", note = "The two rules were read side by side.";
const ALWAYS = "Send every finished report to the project channel before closing the task.";
const NEVER = "Keep finished reports on the task and send nothing to the project channel.";
let root: string, previous: string | undefined, made = 0;

beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rule-conflicts-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR, ROLLOUT_FILE), JSON.stringify({ version: 1, blockTemporary: false, legacySelection: false }));
  made = 0;
  setSystemTime(START + 10 * DAY);
});
afterEach(() => {
  setSystemTime();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

const rule = (id: string): RoleMemoryRule => {
  const row = roleMemoryCollection()?.get(`r:${id}`);
  if (row?.kind !== "rule") throw Error("missing fixture rule");
  return row;
};
function put(text: string, said: number, extra: Partial<RoleMemoryRule> = {}, scope = SCOPE): string {
  const id = `r_${(++made).toString(16).padStart(16, "0")}`;
  roleMemoryCollection(true)!.boundedPatch(3, tx => {
    const held = tx.get(`s:${scope}`), row = held?.kind === "scope" ? held : { kind: "scope" as const, scope, revision: 0, active: [], history: [] };
    tx.put({ kind: "rule", id, scope, rule: text, why, state: "active", hints: [], source: { project: PROJECT, pipelineId: "source-lane", stageId: "build", attempt: made, roleId: "builder", fixRound: false, conversationId: "source-writer" }, createdAt: day(said), changedAt: day(said), ...extra });
    tx.put({ ...row, revision: row.revision + 1, active: [...row.active, id] });
  });
  return id;
}
const lesson = (text: string, said: number, scope = SCOPE) => put(text, said, {}, scope);
/** A rule the operator settled on a form. */
const decided = (text: string, said: number, scope = SCOPE) => put(text, said, { wordAt: day(said),
  source: { origin: "decision", project: PROJECT, reviewId: `pr_${String(made).padStart(32, "0")}`, author: "typed" } as never }, scope);
/** A rule the operator gave in a message; no form stands behind it. */
const told = (text: string, said: number) => put(text, said, { wordAt: day(said),
  source: { origin: "decision", project: PROJECT, messageRef: `send-${made}`, author: "typed", roleId: null, fixRound: false } });
/** The operator's form answer, waiting for a pass to adopt it. */
function answered(comment: string, said: number): string {
  const id = `pr_${"0".repeat(31)}1`;
  insertSeatRound({ id, project: PROJECT, taskId: null, title: "Where reports go", createdAt: day(said), source: { conversationId: null }, publicationKey: "reports-form", inputDigest: "fixture", variants: [], questions: [],
    decision: { at: day(said), revision: 1, chosen: [], answers: [], comment, decidedBy: { kind: "operator" } } } as unknown as PrototypeReviewRound);
  return id;
}
const block = (now = at(30)) => learnedRulesSnapshot(PROJECT, "builder", Infinity, undefined, false, now).block;
const pass = () => claimPass({ project: PROJECT, repoDir: root, now: START + 10 * DAY })!;
const plan = (edits: Partial<CurationApply>, order: string[], scope = SCOPE): CurationApply => {
  const held = roleMemoryCollection()!.get(`s:${scope}`);
  return { scopes: [{ scope, revision: held?.kind === "scope" ? held.revision : 0, order }], ...edits };
};
const given = (now = at(30)) => learnedRulesSnapshot(PROJECT, "builder", Infinity, undefined, false, now).rules.map(row => row.id).sort();
const refusal = (call: () => unknown) => { try { call(); } catch (error) { return error as Error & { code?: string }; } throw Error("expected a refusal"); };
const signals = () => memoryProblemSignals(PROJECT, []);
const report = { statement: "The two rules give opposite instructions about finished reports.", evidence: "Both came from the operator and neither names the other." };

test("of two operator words about the same thing the newest holds, and the older stays in the archive linked to it", () => {
  const older = decided(ALWAYS, 0), newer = decided(NEVER, 4);
  const p = pass();
  expect(refusal(() => applyCuration(p, plan({ archive: [{ id: newer, reason: "contradicted", against: older, note }] }, [older]), at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  applyCuration(p, plan({ archive: [{ id: older, reason: "contradicted", against: newer, note }] }, [newer]), at(2));
  expect(given()).toEqual([newer]);
  expect(rule(older)).toMatchObject({ state: "archived", reason: "contradicted", against: newer });
  expect(rule(newer).replaces).toEqual([older]);
  // The operator brings it back; the curator cannot.
  expect(refusal(() => applyCuration(p, plan({ restore: [older] }, [newer, older]), at(3)))).toMatchObject({ code: "CURATE_RESTORE" });
  restoreRule(older, at(4));
  expect(given()).toEqual([older]);
});

test("a lesson never takes the operator's rule out, however new it is, and neither replaces the other by itself", () => {
  const word = decided(ALWAYS, 0), later = lesson(NEVER, 8);
  const p = pass();
  expect(refusal(() => applyCuration(p, plan({ archive: [{ id: word, reason: "contradicted", against: later, note }] }, [later]), at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  expect(given()).toEqual([word, later].sort());
  expect(refusal(() => applyCuration(p, plan({ archive: [{ id: later, reason: "contradicted", against: word, note }] }, [word]), at(1)))).toMatchObject({ code: "CURATE_REPLACES" });
  applyCuration(p, plan({ conflict: [{ ids: [word, later], note }] }, [word, later]), at(2));
  expect(given()).toEqual([word, later].sort());
  expect(rule(later)).toMatchObject({ rule: NEVER, conflictsWith: [word] });
  expect(signals()).toEqual([]);
});

test("a hold rejects new curator exceptions atomically and the pass can keep ordinary rules", () => {
  const standing = lesson(ALWAYS, 0), passing = lesson(NEVER, 1);
  const p = pass(), revision = roleMemoryCollection()!.revision();
  fs.unlinkSync(path.join(process.env.LLV_STATE_DIR!, ROLLOUT_FILE));
  const edit = { temporary: [{ id: passing, until: day(14), covers: [standing], note }] };
  expect(refusal(() => applyCuration(p, plan(edit, [standing, passing]), at(1)))).toMatchObject({ code: "TEMPORARY_RULES_PAUSED" });
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  applyCuration(p, plan({}, [standing, passing]), at(2));
  expect(given()).toEqual([standing, passing].sort());
});

test("one rule takes another's place only inside one scope and with one term", () => {
  const role = roleScope(PROJECT, "builder"), until = day(14);
  const standing = lesson(ALWAYS, 0), narrow = lesson(NEVER, 2, role), passing = lesson(NEVER, 4);
  const p = pass();
  applyCuration(p, plan({ temporary: [{ id: passing, until, covers: [standing], note }] }, [standing, passing]), at(1));
  const across = plan({ archive: [{ id: standing, reason: "contradicted", against: narrow, note }] }, [passing]);
  across.scopes.push(...plan({}, [narrow], role).scopes);
  expect(refusal(() => applyCuration(p, across, at(2)))).toMatchObject({ code: "CURATE_REPLACES" });
  // A standing rule must not leave with the temporary one that repeats or opposes it.
  for (const reason of ["contradicted", "duplicate"] as const) {
    expect(refusal(() => applyCuration(p, plan({ archive: [{ id: standing, reason, against: passing, note }] }, [passing]), at(2)))).toMatchObject({ code: "CURATE_TEMPORARY" });
  }
  expect(refusal(() => applyCuration(p, plan({ merge: [{ into: standing, from: [passing], rule: ALWAYS, note }] }, [standing]), at(2)))).toMatchObject({ code: "CURATE_TEMPORARY" });
  expect(given(day(12))).toEqual([narrow, passing].sort());
  expect(given(day(14))).toEqual([standing, narrow].sort());
});

test("the operator's rule keeps its words and its level; a wider reach is their question and never the curator's", () => {
  const role = roleScope(PROJECT, "builder"), critic = roleScope(PROJECT, "visual-critic");
  const word = decided(ALWAYS, 0, role), other = lesson("Send each finished report to the channel of its project.", 2, critic), wide = lesson("Send finished reports to the project channel at once.", 3);
  const own = pass(), p = readPass(own.id)!;
  const across = (edits: Partial<CurationApply>, project: string[], builder: string[], visual: string[]) => ({ ...edits, scopes: [
    ...plan({}, project).scopes, ...plan({}, builder, role).scopes, ...plan({}, visual, critic).scopes] }) as CurationApply;
  const before = roleMemoryCollection()!.revision();
  for (const edits of [
    across({ move: [{ id: word, to: SCOPE, note }] }, [wide, word], [], [other]),
    across({ rewrite: [{ id: word, rule: NEVER, note }] }, [wide], [word], [other]),
    across({ split: [{ id: word, note, parts: [{ to: role, rule: ALWAYS }, { to: critic, rule: ALWAYS }] }] }, [wide], [word], [other, `split:${word}:1`]),
  ]) expect(refusal(() => applyCuration(p, edits, at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  for (const edits of [
    across({ merge: [{ into: wide, from: [word], rule: ALWAYS, note }] }, [wide], [], [other]),
    // The combined rule would have risen to the project through the lesson.
    across({ move: [{ id: other, to: SCOPE, note }], merge: [{ into: other, from: [word], rule: ALWAYS, note }] }, [wide, other], [], []),
  ]) expect(refusal(() => applyCuration(p, edits, at(1)))).toMatchObject({ code: "CURATE_WIDENS" });
  expect(roleMemoryCollection()!.revision()).toBe(before);

  // The pair stays and the seat gets the question once.
  applyCuration(p, across({ conflict: [{ ids: [word, wide], note, ...report }] }, [wide], [word], [other]), at(2));
  expect(given()).toEqual([word, wide].sort());
  expect(signals()).toHaveLength(1);
  expect(refusal(() => applyCuration(p, across({ conflict: [{ ids: [other, wide], note, ...report }] }, [wide], [word], [other]), at(3)))).toMatchObject({ code: "CURATE_CONFLICT" });
  const said = "Yes, every role here sends its report";
  leaveLessonForSeat({ project: PROJECT, conversationId: "fixture-seat" }, { rewrite: { id: wide, rule: "Send every finished report to the project channel.", why }, operatorQuote: said }, at(9),
    () => ({ text: said, at: at(8), messageRef: "fixture-message", conversationId: "fixture-seat" }));
  expect(signals()).toEqual([]);
  expect(rule(word)).toMatchObject({ rule: ALWAYS, state: "active", scope: role });
});

test("inside its own scope a merge with the operator's rule keeps the words of their newest rule", () => {
  const older = decided("Send a finished report to the project channel.", 0), newest = decided(ALWAYS, 4), same = lesson("Send finished reports to the channel of the project.", 6);
  const p = pass();
  for (const text of [MERGED, "Send a finished report to the project channel."]) {
    expect(refusal(() => applyCuration(p, plan({ merge: [{ into: older, from: [newest, same], rule: text, note }] }, [older]), at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  }
  applyCuration(p, plan({ merge: [{ into: older, from: [newest, same], rule: ALWAYS, note }] }, [older]), at(2));
  expect(given()).toEqual([older]);
  expect(rule(older).rule).toBe(ALWAYS);
});

const MERGED = "Send a finished report to the project channel after a release; keep it on the task after a rehearsal.";
const RELEASE = "Send the finished report to the project channel after a release.", REHEARSAL = "Keep the finished report on the task after a rehearsal.";
const situations = (first: string, second: string) => [{ id: first, text: "after a release" }, { id: second, text: "after a rehearsal" }];

test("a merge of two situations shows both conditions, keeps the originals linked, and one restore undoes all of it", () => {
  const release = lesson(RELEASE, 0), rehearsal = lesson(REHEARSAL, 2), third = lesson("Keep the finished report on the task after a dry run.", 3);
  const p = pass();
  const merged = "Send a finished report to the project channel after a release; keep it on the task after a rehearsal or a dry run.";
  applyCuration(p, plan({ merge: [{ into: release, from: [rehearsal, third], rule: merged, note,
    situations: [...situations(release, rehearsal), { id: third, text: "a dry run" }] }] }, [release]), at(1));
  expect(given()).toEqual([release]);
  expect(rule(release)).toMatchObject({ rule: merged, mergedFrom: [rehearsal, third] });
  for (const id of [rehearsal, third]) expect(rule(id)).toMatchObject({ state: "merged", mergedInto: release });

  restoreRule(rehearsal, at(2));
  expect(given()).toEqual([release, rehearsal, third].sort());
  expect(rule(release)).toMatchObject({ rule: RELEASE, state: "active" });
  expect(rule(release).mergedFrom ?? []).toEqual([]);
  expect(rule(rehearsal)).toMatchObject({ rule: REHEARSAL, state: "active" });
  expect(rule(rehearsal).situationMerge).toBeUndefined();
  // The merged wording is still in the rule's history.
  expect(rule(release).versions!.some(id => rule(id).rule === merged)).toBe(true);
});

test("restoring one source after the merged text changed again brings back that source alone", () => {
  const release = lesson(RELEASE, 0), rehearsal = lesson(REHEARSAL, 2);
  applyCuration(pass(), plan({ merge: [{ into: release, from: [rehearsal], rule: MERGED, note, situations: situations(release, rehearsal) }] }, [release]), at(1));
  const later = "Send a finished report to the channel after a release, and after a rehearsal keep it on the task page.";
  leaveLessonForSeat({ project: PROJECT, conversationId: "fixture-seat" }, { rewrite: { id: release, rule: later, why } }, at(2));
  restoreRule(rehearsal, at(3));
  expect(given()).toEqual([release, rehearsal].sort());
  expect(rule(release).rule).toBe(later);
});

test("a merge that would lose a condition is refused and changes nothing", () => {
  const release = lesson(RELEASE, 0), rehearsal = lesson(REHEARSAL, 2), own = lesson("Write the report in the role's own words after a rehearsal.", 2, roleScope(PROJECT, "builder"));
  const p = pass(), revision = roleMemoryCollection()!.revision();
  const merge = (edit: object) => refusal(() => applyCuration(p, plan({ merge: [{ into: release, from: [rehearsal], rule: MERGED, note, situations: situations(release, rehearsal), ...edit }] }, [release]), at(1)));
  // The merged rule does not contain the second condition.
  expect(merge({ rule: "Send a finished report to the project channel after a release and close the task." })).toMatchObject({ code: "CURATE_SITUATIONS" });
  expect(merge({ situations: [{ id: release, text: "after a release" }, { id: release, text: "after a rehearsal" }] })).toMatchObject({ code: "CURATE_SITUATIONS" });
  // One phrase cannot stand for both.
  expect(merge({ situations: [{ id: release, text: "after a release" }, { id: rehearsal, text: "a release" }] })).toMatchObject({ code: "CURATE_SITUATIONS" });
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  const role = roleMemoryCollection()!.get(`s:${roleScope(PROJECT, "builder")}`);
  const both = plan({ merge: [{ into: release, from: [own], rule: MERGED, note, situations: situations(release, own) }] }, [release, rehearsal]);
  both.scopes.push({ scope: roleScope(PROJECT, "builder"), revision: role?.kind === "scope" ? role.revision : 0, order: [] });
  expect(refusal(() => applyCuration(p, both, at(1)))).toMatchObject({ code: "CURATE_SITUATIONS" });
});

test("two rules for different situations that one text cannot hold both survive, each naming the other", () => {
  const release = decided(RELEASE, 0), rehearsal = decided(REHEARSAL, 2);
  const p = pass();
  applyCuration(p, plan({ link: [{ ids: [release, rehearsal], note }] }, [release, rehearsal]), at(1));
  expect(given()).toEqual([release, rehearsal].sort());
  expect(rule(release)).toMatchObject({ rule: RELEASE, linked: [rehearsal] });
  expect(rule(rehearsal)).toMatchObject({ rule: REHEARSAL, linked: [release] });
  expect(signals()).toEqual([]);
  patchPass(p.id, { state: "succeeded", endedAt: at(5) });
  expect(revertCuratorPass(p.id, at(6)).skipped).toEqual([]);
  expect(rule(release).linked).toBeUndefined();
});

test("a pair that could be a change of mind or two situations stays whole with its dates and is recorded", () => {
  const first = lesson(ALWAYS, 0), second = lesson(NEVER, 4);
  const p = pass();
  applyCuration(p, plan({ conflict: [{ ids: [first, second], note }] }, [first, second]), at(1));
  expect(given()).toEqual([first, second].sort());
  expect(rule(first)).toMatchObject({ rule: ALWAYS, conflictsWith: [second], note });
  expect(rule(second)).toMatchObject({ rule: NEVER, conflictsWith: [first], note });
  const block = learnedRulesSnapshot(PROJECT, "builder", Infinity, undefined, false, at(2)).block;
  for (const [id, said] of [[first, 0], [second, 4]] as const) expect(block).toContain(`- [${id}] ${day(said).slice(0, 10).replaceAll("-", "")} `);
  expect(projectView(PROJECT).scopes.find(scope => scope.scope === SCOPE)!.active.find(row => row.id === first)?.conflictsWith).toEqual([second]);
  // A record is not a report: only two operator words reach the seat.
  expect(signals()).toEqual([]);
  expect(refusal(() => applyCuration(p, plan({ conflict: [{ ids: [first, second], note, ...report }] }, [first, second]), at(3)))).toMatchObject({ code: "CURATE_CONFLICT" });
  // Once it is clear that these are two situations, the link ends the record.
  applyCuration(p, plan({ link: [{ ids: [first, second], note }] }, [first, second]), at(4));
  expect(rule(first).conflictsWith).toBeUndefined();
  expect(rule(second)).toMatchObject({ linked: [first] });
});

test("two operator words that disagree on something costly go to the seat, and the stricter holds until the answer", () => {
  const loose = decided("Publish the finished report as soon as its checks pass.", 0);
  const strict = decided("Publish a finished report only after the operator has read it.", 0);
  const p = pass();
  applyCuration(p, plan({ conflict: [{ ids: [loose, strict], note, ...report, stricter: strict }] }, [loose, strict]), at(1));
  expect(given()).toEqual([strict]);
  // Neither rule left: both keep their text and their place.
  expect(rule(loose)).toMatchObject({ state: "active", conflictsWith: [strict] });
  const [signal] = signals();
  expect(signals()).toHaveLength(1);
  for (const id of [loose, strict]) expect(signal.label).toContain(id);
  // The next pass cannot settle it for the operator, nor report it twice.
  for (const edits of [
    { archive: [{ id: loose, reason: "contradicted" as const, against: strict, note }] },
    { archive: [{ id: strict, reason: "contradicted" as const, against: loose, note }] },
  ]) expect(refusal(() => applyCuration(p, plan(edits, [edits.archive[0].id === loose ? strict : loose]), at(2)))).toMatchObject({ code: "CURATE_CONFLICT" });
  expect(refusal(() => applyCuration(p, plan({ link: [{ ids: [loose, strict], note }] }, [loose, strict]), at(2)))).toMatchObject({ code: "CURATE_CONFLICT" });
  expect(refusal(() => applyCuration(p, plan({ merge: [{ into: strict, from: [loose], rule: MERGED, note }] }, [strict]), at(2)))).toMatchObject({ code: "CURATE_TEMPORARY" });
  applyCuration(p, plan({ conflict: [{ ids: [strict, loose], note, ...report }] }, [loose, strict]), at(3));
  expect(signals()).toHaveLength(1);

  // The operator chooses the looser one: it is in force, and the report ends.
  const said = "Publish as soon as the checks pass, I do not need to read it";
  leaveLessonForSeat({ project: PROJECT, conversationId: "fixture-seat" }, { replace: { id: loose, replaces: strict }, operatorQuote: said }, at(9),
    () => ({ text: said, at: at(8), messageRef: "fixture-message", conversationId: "fixture-seat" }));
  expect(given()).toEqual([loose]);
  expect(rule(loose).conflictsWith).toBeUndefined();
  expect(signals()).toEqual([]);
});

test("an operator answer that keeps both in their own situations frees the held rule", () => {
  const loose = decided("Publish the finished report as soon as its checks pass.", 0);
  const strict = decided("Publish a finished report only after the operator has read it.", 0);
  applyCuration(pass(), plan({ conflict: [{ ids: [loose, strict], note, ...report, stricter: strict }] }, [loose, strict]), at(1));
  const said = "Reading first is only for the reports that go to customers";
  leaveLessonForSeat({ project: PROJECT, conversationId: "fixture-seat" }, { rewrite: { id: strict, rule: "Publish a customer report only after the operator has read it.", why }, operatorQuote: said }, at(9),
    () => ({ text: said, at: at(8), messageRef: "fixture-message", conversationId: "fixture-seat" }));
  expect(given()).toEqual([loose, strict].sort());
  expect(signals()).toEqual([]);
});

test("a temporary word gets an end, covers the standing rule until then, and leaves it whole", () => {
  const words = "Only until the release, keep reports on the task", form = answered(words, 9.9);
  const standing = decided(ALWAYS, 0), later = lesson("Keep reports of this week on the task alone.", 9);
  const p = pass(), until = day(14), passing = p.decisionEvidence!.find(ref => "reviewId" in ref && ref.reviewId === form)!.id;
  const adoptDecision = [{ evidence: passing, quote: words, to: SCOPE, rule: NEVER, why, note }];
  expect(refusal(() => applyCuration(p, plan({ temporary: [{ id: later, until, covers: [standing], note }] }, [standing, later]), at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  // The standing rule cannot leave for a rule that ends.
  for (const edits of [
    { archive: [{ id: standing, reason: "contradicted" as const, against: passing, note }] },
    { merge: [{ into: passing, from: [standing], rule: NEVER, note }] },
  ]) expect(refusal(() => applyCuration(p, plan({ adoptDecision, ...edits, temporary: [{ id: passing, until, note }] }, [passing, later]), at(1)))).toMatchObject({ code: "CURATE_TEMPORARY" });
  applyCuration(p, plan({ adoptDecision, temporary: [{ id: `decision:${passing}`, until, covers: [standing], note }] }, [standing, passing, later]), at(2));
  expect(given(day(12))).toEqual([passing, later].sort());
  expect(given(day(14))).toEqual([standing, later].sort());
  expect(rule(standing)).toMatchObject({ state: "active", rule: ALWAYS });
  // While it is covered, the standing rule cannot be folded into another text.
  expect(refusal(() => applyCuration(p, plan({ merge: [{ into: later, from: [standing], rule: MERGED, note }] }, [passing, later]), at(3)))).toMatchObject({ code: "CURATE_TEMPORARY" });
  expect(refusal(() => applyCuration(p, plan({ archive: [{ id: passing, reason: "stale", note }] }, [standing, later]), at(3)))).toMatchObject({ code: "CURATE_DECISION" });
  // Ended, it can leave the list like any stale rule.
  applyCuration(p, plan({ archive: [{ id: passing, reason: "stale", note }] }, [standing, later]), day(15));
  expect(given(day(16))).toEqual([standing, later].sort());
});

test("the curator cannot give an earlier operator's rule an end; a lesson can take one", () => {
  const form = decided(ALWAYS, 0), message = told(NEVER, 2), own = lesson("Close the finished task before writing its report.", 3);
  const p = pass(), until = day(14), revision = roleMemoryCollection()!.revision(), all = [form, message, own];
  for (const id of [form, message]) {
    const before = rule(id);
    expect(refusal(() => applyCuration(p, plan({ temporary: [{ id, until, note }] }, all), at(1)))).toMatchObject({ code: "CURATE_DECISION" });
    expect(rule(id)).toEqual(before);
  }
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  applyCuration(p, plan({ temporary: [{ id: own, until, note }] }, all), at(2));
  expect(rule(own).expiresAt).toBe(until);
  expect(given(day(15))).toEqual([form, message].sort());
});

/** The call is refused and leaves every row and revision as it was. */
const unchanged = (call: () => unknown) => {
  const revision = roleMemoryCollection()!.revision(), rows = roleMemoryCollection()!.snapshot();
  const error = refusal(call);
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  expect(roleMemoryCollection()!.snapshot()).toEqual(rows);
  return error;
};

test.each<[string, (older: string, newer: string) => Partial<CurationApply>]>([
  ["replaced", (older, newer) => ({ archive: [{ id: older, reason: "contradicted", against: newer, note }] })],
  ["left as a duplicate of", (older, newer) => ({ archive: [{ id: older, reason: "duplicate", against: newer, note }] })],
])("a lesson takes no end in a later call while a standing rule it %s is gone; restored and covered, that rule returns", (_name, leave) => {
  const older = lesson(ALWAYS, 0), newer = lesson(NEVER, 4), until = day(14);
  const p = pass();
  applyCuration(p, plan(leave(older, newer), [newer]), at(1));
  const refused = unchanged(() => applyCuration(p, plan({ temporary: [{ id: newer, until, note }] }, [newer]), at(2)));
  expect(refused).toMatchObject({ code: "CURATE_TEMPORARY" });
  expect(refused.message).toContain(older);
  // Restored alone, it would oppose the exception until its end.
  expect(unchanged(() => applyCuration(p, plan({ restore: [older], temporary: [{ id: newer, until, note }] }, [older, newer]), at(2)))).toMatchObject({ code: "CURATE_TEMPORARY" });
  applyCuration(p, plan({ restore: [older], temporary: [{ id: newer, until, covers: [older], note }] }, [older, newer]), at(3));
  expect(given(day(12))).toEqual([newer]);
  expect(given(day(14))).toEqual([older]);
  expect(given(day(15))).toEqual([older]);
});

test("a lesson takes no end in a later call while a standing rule merged into it is gone", () => {
  const older = lesson(ALWAYS, 0), middle = lesson(RELEASE, 2), newer = lesson(NEVER, 4), until = day(14);
  const p = pass();
  applyCuration(p, plan({ merge: [{ into: middle, from: [older], rule: MERGED, note }] }, [middle, newer]), at(1));
  applyCuration(p, plan({ merge: [{ into: newer, from: [middle], rule: MERGED, note }] }, [newer]), at(2));
  const refused = unchanged(() => applyCuration(p, plan({ temporary: [{ id: newer, until, note }] }, [newer]), at(3)));
  expect(refused).toMatchObject({ code: "CURATE_TEMPORARY" });
  for (const id of [older, middle]) expect(refused.message).toContain(id);
  // The operator brings both back; the exception can then cover them.
  restoreRule(middle, at(4)); restoreRule(older, at(4));
  expect(given()).toEqual([older, middle, newer].sort());
  applyCuration(p, plan({ temporary: [{ id: newer, until, note }] }, [older, middle, newer]), at(5));
  expect(given(day(14))).toEqual([older, middle].sort());
});

test("a rule replaced by a lesson that later merged into another still keeps that one from ending", () => {
  const older = lesson(ALWAYS, 0), newer = lesson(NEVER, 4), into = lesson(REHEARSAL, 5);
  const p = pass();
  applyCuration(p, plan({ archive: [{ id: older, reason: "contradicted", against: newer, note }] }, [newer, into]), at(1));
  applyCuration(p, plan({ merge: [{ into, from: [newer], rule: NEVER, note }] }, [into]), at(2));
  const refused = unchanged(() => applyCuration(p, plan({ temporary: [{ id: into, until: day(14), note }] }, [into]), at(3)));
  expect(refused).toMatchObject({ code: "CURATE_TEMPORARY" });
  for (const id of [older, newer]) expect(refused.message).toContain(id);
});

test("a lesson that only took in repeats of itself, or a rule that ended first, can still take an end", () => {
  const standing = lesson(ALWAYS, 0), own = lesson(NEVER, 4), until = day(14);
  const p = pass();
  expect(agent({ rule: NEVER }, at(1)).mergedInto).toBe(own);
  put(RELEASE, 1, { state: "merged", reason: "duplicate", mergedInto: own, mergedAt: day(5), expiresAt: day(12) });
  roleMemoryCollection()!.boundedPatch(2, tx => {
    const held = tx.get(`s:${SCOPE}`);
    if (held?.kind === "scope") tx.put({ ...held, active: [standing, own] });
  });
  applyCuration(p, plan({ temporary: [{ id: own, until, covers: [standing], note }] }, [standing, own]), at(2));
  expect(given(day(12))).toEqual([own]);
  expect(given(day(14))).toEqual([standing]);
});

test("an exception the curator puts over another also covers its standing rule", () => {
  const standing = lesson(ALWAYS, 0), first = lesson(NEVER, 2), longer = lesson("Keep every report on the task until the release is out.", 4);
  const p = pass(), all = [standing, first, longer];
  applyCuration(p, plan({ temporary: [{ id: first, until: day(12), covers: [standing], note }] }, all), at(1));
  applyCuration(p, plan({ temporary: [{ id: longer, until: day(14), covers: [first], note }] }, all), at(2));
  for (const n of [11, 13]) expect(given(day(n))).toEqual([longer]);
  expect(given(day(14))).toEqual([standing]);
});

test("a rule from the operator's message is as protected as one from a form", () => {
  const word = told(ALWAYS, 0), own = lesson("Send finished reports to the channel of the project.", 6);
  const p = pass(), revision = roleMemoryCollection()!.revision(), before = rule(word);
  const role = roleScope(PROJECT, "builder"), moved = plan({ move: [{ id: word, to: role, note }] }, [own]);
  moved.scopes.push({ scope: role, revision: 0, order: [word] });
  const edits: CurationApply[] = [
    ...(["stale", "task-specific", "budget"] as const).map(reason => plan({ archive: [{ id: word, reason, note }] }, [own])),
    ...(["duplicate", "contradicted"] as const).map(reason => plan({ archive: [{ id: word, reason, against: own, note }] }, [own])),
    plan({ problem: [{ id: word, note, ...report }] }, [own]),
    plan({ rewrite: [{ id: word, rule: NEVER, note }] }, [word, own]),
    plan({ merge: [{ into: own, from: [word], rule: NEVER, note }] }, [own]),
    moved,
  ];
  for (const edit of edits) expect(refusal(() => applyCuration(p, edit, at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  const seat = { project: PROJECT, conversationId: "fixture-seat" };
  expect(refusal(() => leaveLessonForSeat(seat, { rewrite: { id: word, rule: NEVER, why } }, at(1)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  expect(rule(word)).toEqual(before);
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  // Without a curator the emergency eviction takes the lesson, never the word.
  const spare = lesson("Read the migration notes before changing a table.", 8);
  expect(retainRules([word, own, spare].map(rule), at(2), new Set(), 10).active.map(row => row.id)).toEqual([word, spare]);
});

test("a lesson that takes in the operator's message rule carries its mark, date and protection from then on", () => {
  const word = told(ALWAYS, 1), own = lesson("Send finished reports to the channel of the project.", 6);
  const p = pass();
  applyCuration(p, plan({ merge: [{ into: own, from: [word], rule: ALWAYS, note }] }, [own]), at(1));
  const kept = () => {
    expect(block()).toContain(`- [${own}] ${day(1).slice(0, 10).replaceAll("-", "")}* ${ALWAYS}`);
    const revision = roleMemoryCollection()!.revision();
    for (const edits of [{ archive: [{ id: own, reason: "stale" as const, note }] }, { rewrite: [{ id: own, rule: NEVER, note }] }]) {
      expect(refusal(() => applyCuration(p, plan(edits, "archive" in edits ? [] : [own]), at(5)))).toMatchObject({ code: "CURATE_DECISION" });
    }
    expect(roleMemoryCollection()!.revision()).toBe(revision);
  };
  expect(rule(own).acceptedDecisionIds).toEqual([word]);
  kept();
  applyCuration(p, plan({}, [own]), at(6));
  kept();
  const said = "From now on keep the reports on the task";
  leaveLessonForSeat({ project: PROJECT, conversationId: "fixture-seat" }, { lesson: { scope: "project", rule: NEVER, why, replaces: own }, operatorQuote: said }, at(9),
    () => ({ text: said, at: at(8), messageRef: "fixture-message", conversationId: "fixture-seat" }));
  expect(rule(own)).toMatchObject({ state: "archived", reason: "contradicted" });
});

test("an operator's message rule merged before ids were recorded still protects the rule that took it in", () => {
  const own = lesson(ALWAYS, 6), word = told(ALWAYS, 1), reworded = told(NEVER, 1), other = lesson(NEVER, 5);
  roleMemoryCollection()!.boundedPatch(8, tx => {
    const scope = tx.get(`s:${SCOPE}`);
    if (scope?.kind !== "scope") throw Error("missing scope");
    tx.put({ ...rule(word), state: "merged", reason: "duplicate", mergedInto: own, mergedAt: day(7) });
    // An agent had changed this one's words, so they are no longer the operator's.
    tx.put({ ...rule(reworded), state: "merged", reason: "duplicate", mergedInto: other, mergedAt: day(7), revisedBy: { by: "agent", at: day(3) }, wordingRevision: { by: "agent", at: day(3) } });
    tx.put({ ...rule(own), mergedFrom: [word] });
    tx.put({ ...rule(other), mergedFrom: [reworded] });
    tx.put({ ...scope, active: [own, other] });
  });
  expect(block()).toContain(`- [${own}] ${day(1).slice(0, 10).replaceAll("-", "")}* ${ALWAYS}`);
  expect(block()).toContain(`- [${other}] ${day(5).slice(0, 10).replaceAll("-", "")} ${NEVER}`);
  const p = pass();
  expect(refusal(() => applyCuration(p, plan({ archive: [{ id: own, reason: "stale", note }] }, [other]), at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  applyCuration(p, plan({ archive: [{ id: other, reason: "stale", note }] }, [own]), at(1));
});

test("rules of two projects never merge, and an unconnected pair is left as it is", () => {
  const mine = lesson(RELEASE, 0), theirs = lesson(REHEARSAL, 2, projectScope(OTHER));
  // A machine pass may read both projects; the merge is refused all the same.
  const own = pass();
  curationCollection()!.boundedPatch(1, tx => tx.put({ ...own, scopes: [SCOPE, projectScope(OTHER)] }));
  const p = readPass(own.id)!;
  const both = plan({ merge: [{ into: mine, from: [theirs], rule: MERGED, note }] }, [mine]);
  both.scopes.push({ scope: projectScope(OTHER), revision: 1, order: [] });
  expect(refusal(() => applyCuration(p, both, at(1)))).toMatchObject({ code: "CURATE_PROJECTS" });
  expect(rule(theirs)).toMatchObject({ state: "active", rule: REHEARSAL });
});

test("a move or a split never carries a rule into another project, alone or before a merge", () => {
  const theirs = projectScope(OTHER), role = roleScope(PROJECT, "builder"), foreignRole = roleScope(OTHER, "builder");
  const all = [SCOPE, theirs, role, foreignRole, "machine", "role:*:builder"];
  const mine = lesson(RELEASE, 0), foreign = lesson(REHEARSAL, 2, theirs), narrow = lesson(ALWAYS, 3, role), wide = lesson(NEVER, 3, "machine");
  const own = pass();
  curationCollection()!.boundedPatch(1, tx => tx.put({ ...own, scopes: all }));
  const p = readPass(own.id)!;
  const call = (edits: Partial<CurationApply>, orders: Record<string, string[]> = {}) => ({ ...edits, scopes: all.map(scope => {
    const held = roleMemoryCollection()!.get(`s:${scope}`), row = held?.kind === "scope" ? held : { revision: 0, active: [] as string[] };
    return { scope, revision: row.revision, order: orders[scope] ?? row.active };
  }) }) as CurationApply;
  const parts = (...to: string[]) => to.map((scope, index) => ({ to: scope, rule: index ? REHEARSAL : RELEASE }));
  for (const edits of [
    call({ move: [{ id: foreign, to: SCOPE, note }], merge: [{ into: foreign, from: [mine], rule: MERGED, note }] }, { [theirs]: [], [SCOPE]: [foreign] }),
    call({ move: [{ id: foreign, to: SCOPE, note }], merge: [{ into: mine, from: [foreign], rule: MERGED, note }] }, { [theirs]: [] }),
    call({ move: [{ id: foreign, to: SCOPE, note }] }, { [theirs]: [], [SCOPE]: [mine, foreign] }),
    call({ move: [{ id: narrow, to: foreignRole, note }] }, { [role]: [], [foreignRole]: [narrow] }),
    call({ split: [{ id: mine, note, parts: parts(SCOPE, theirs) }] }, { [theirs]: [foreign, `split:${mine}:1`] }),
    call({ split: [{ id: mine, note, parts: parts(theirs, SCOPE) }] }, { [theirs]: [foreign, mine], [SCOPE]: [`split:${mine}:1`] }),
  ]) expect(unchanged(() => applyCuration(p, edits, at(1)))).toMatchObject({ code: "CURATE_PROJECTS" });

  // Its own project and every level without a project stay open.
  let minute = 1, from = role;
  for (const to of [SCOPE, "role:*:builder", "machine", SCOPE]) {
    const rest = (scope: string) => { const held = roleMemoryCollection()!.get(`s:${scope}`); return held?.kind === "scope" ? held.active.filter(id => id !== narrow) : []; };
    applyCuration(p, call({ move: [{ id: narrow, to, note }] }, { [from]: rest(from), [to]: [...rest(to), narrow] }), at(++minute));
    expect(rule(narrow)).toMatchObject({ scope: to, state: "active", rule: ALWAYS });
    from = to;
  }
  const split = applyCuration(p, call({ split: [{ id: wide, note, parts: parts("machine", theirs) }] }, { [theirs]: [foreign, `split:${wide}:1`] }), at(++minute));
  expect(rule(split.placeholders[`split:${wide}:1`]).scope).toBe(theirs);
});

/** Lessons that fill a scope past the emergency ceiling. */
const crowd = (said: number) => Array.from({ length: Math.ceil(ROLE_MEMORY_BOUND * 1.25 / 280) }, (_, n) => lesson(`Check sample ${n} ${"\u754c".repeat(270)}`, said));
const agent = (lesson: object, now: string) => leaveCorrectionForRole({ project: PROJECT, conversationId: "fixture-builder", roleId: "builder" }, { correction: true, lesson: { scope: "project", why, ...lesson } }, now).left[0]!;

test.each(["project", "machine"])("in a full scope without curation a standing rule outlives its exception held at the %s level", level => {
  // The oldest rule with no evidence behind it: the next one to leave for room.
  const standing = lesson(ALWAYS, -9), restored = lesson(RELEASE, -8);
  const other = lesson(REHEARSAL, 9);
  // A live pass: nobody else can curate, so only eviction makes room.
  const p = pass(), until = day(12);
  const exception = agent({ rule: NEVER, replaces: standing, until }, at(1));
  expect(exception).toMatchObject({ covers: standing, archived: [] });
  roleMemoryCollection()!.boundedPatch(8, tx => {
    // Reviewed, so that the exception has no protection of its own.
    tx.put({ ...rule(exception.id), scope: level === "machine" ? "machine" : SCOPE, curatedAt: at(2) });
    tx.put({ ...rule(restored), state: "archived", reason: "stale" });
    const held = tx.get(`s:${SCOPE}`);
    if (held?.kind !== "scope") throw Error("missing scope");
    tx.put({ ...held, active: held.active.filter(id => id !== restored && (level === "project" || id !== exception.id)) });
    if (level === "machine") tx.put({ kind: "scope", scope: "machine", revision: 1, active: [exception.id], history: [] });
  });
  const filler = crowd(-1);
  const stays = (left: string[]) => {
    expect(left.length).toBeGreaterThan(0);
    expect(rule(standing)).toMatchObject({ state: "active", rule: ALWAYS });
    expect(given(day(11))).toContain(exception.id);
    expect(given(day(11))).not.toContain(standing);
  };
  const gone = () => filler.filter(id => rule(id).state === "archived");
  const added = agent({ rule: "Name the reader of every finished report in its first line." }, at(3));
  stays(added.archived);
  /** Puts one evicted filler back, so that the next write overflows again. */
  const refill = () => {
    const [id] = gone();
    roleMemoryCollection()!.boundedPatch(8, tx => {
      const held = tx.get(`s:${SCOPE}`);
      if (held?.kind !== "scope") throw Error("missing scope");
      tx.put({ ...held, active: [...held.active, id] });
      tx.put({ ...rule(id), state: "active", reason: undefined });
    });
    return gone();
  };
  const evicted = (write: () => unknown) => { const before = refill(); write(); stays(gone().filter(id => !before.includes(id))); };
  const seat = { project: PROJECT, conversationId: "fixture-seat" };
  let version = "";
  evicted(() => { version = leaveLessonForSeat(seat, { rewrite: { id: other, rule: `${REHEARSAL} Say so in the report.`, why } }, at(4)).left[0]!.version!; });
  evicted(() => revertRule(version, at(5)));
  evicted(() => restoreRule(restored, at(6)));
  expect(given(day(12))).toContain(standing);
  expect(given(day(12))).not.toContain(exception.id);
  // The ended exception goes first, before any standing lesson.
  if (level === "project") {
    const held = roleMemoryCollection()!.get(`s:${SCOPE}`);
    const room = ROLE_MEMORY_BOUND * 1.25 - scopeChars(held?.kind === "scope" ? held.active.map(rule) : []);
    // Fill up to the ceiling, so that the next short lesson needs one short rule to leave.
    if (room > 60) lesson("x".repeat(room - 24), 9);
    expect(agent({ rule: "Put the exact numbers of a finished report into its table." }, day(13)).archived).toEqual([exception.id]);
    expect(rule(exception.id)).toMatchObject({ state: "archived", reason: "budget" });
    expect(given(day(14))).toContain(standing);
  }
  patchPass(p.id, { state: "succeeded", endedAt: day(14) });
});

test("a repeated text that takes over a cover keeps the standing rule in that same write", () => {
  const standing = lesson(ALWAYS, -9), until = day(14), held = put(NEVER, -8, { expiresAt: until, curatedAt: day(-8) });
  crowd(-1); pass();
  const repeated = agent({ rule: NEVER, replaces: standing, until }, at(1));
  expect(repeated.mergedInto).toBe(held);
  expect(repeated.archived.length).toBeGreaterThan(0);
  expect(rule(held).covers).toEqual([standing]);
  expect(rule(standing).state).toBe("active");
  expect(given(day(14))).toContain(standing);
});

test("the curator cannot archive a covered rule for room", () => {
  const standing = lesson(ALWAYS, 0), passing = put(NEVER, 4, { expiresAt: day(14), covers: [] });
  const p = pass();
  applyCuration(p, plan({ temporary: [{ id: passing, until: day(14), covers: [standing], note }] }, [standing, passing]), at(1));
  expect(refusal(() => applyCuration(p, plan({ archive: [{ id: standing, reason: "budget", note }] }, [passing]), at(2)))).toMatchObject({ code: "CURATE_TEMPORARY" });
  expect(rule(standing).state).toBe("active");
});

test("a rule leaves as a duplicate only of one that all its readers also read", () => {
  const theirs = projectScope(OTHER), role = roleScope(PROJECT, "builder"), all = [SCOPE, theirs, role, "machine"];
  const mine = lesson(ALWAYS, 0), foreign = lesson("Send each finished report to the project channel.", 2, theirs);
  const copy = lesson("Send finished reports to the channel of this project.", 3, role), wide = lesson("Send a finished report to the channel of its project.", 4, "machine");
  const own = pass();
  curationCollection()!.boundedPatch(1, tx => tx.put({ ...own, scopes: all }));
  const p = readPass(own.id)!;
  const active = () => all.map(scope => { const held = roleMemoryCollection()!.get(`s:${scope}`); return held?.kind === "scope" ? held : { scope, revision: 0, active: [] as string[] }; });
  const call = (id: string, against: string, edits: Partial<CurationApply> = { archive: [{ id, reason: "duplicate", against, note }] }) =>
    ({ ...edits, scopes: active().map(held => ({ scope: held.scope, revision: held.revision, order: held.active.filter(row => row !== id) })) }) as CurationApply;
  const revision = roleMemoryCollection()!.revision(), rows = roleMemoryCollection()!.snapshot();
  // Another project's rule, a narrower one, and the machine's rule for a project's.
  for (const [id, against] of [[foreign, mine], [mine, copy], [wide, mine]] as const) {
    expect(refusal(() => applyCuration(p, call(id, against), at(1)))).toMatchObject({ code: "CURATE_NARROWS" });
  }
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  expect(roleMemoryCollection()!.snapshot()).toEqual(rows);

  applyCuration(p, call(copy, mine), at(2));
  applyCuration(p, call(mine, wide), at(3));
  expect(rule(copy)).toMatchObject({ state: "archived", reason: "duplicate", against: mine });
  expect(given()).toEqual([wide]);
  // A review of an archive may not record what the archive itself could not.
  const spare = lesson(REHEARSAL, 5), odd = lesson(RELEASE, 5);
  roleMemoryCollection()!.boundedPatch(8, tx => {
    for (const [id, fields] of [[spare, { reason: "budget" }], [odd, { reason: "duplicate", against: foreign }]] as const) tx.put({ ...rule(id), state: "archived", ...fields });
    const held = tx.get(`s:${SCOPE}`);
    if (held?.kind === "scope") tx.put({ ...held, active: [] });
  });
  const review = (id: string, against: string) => call("", "", { reviewArchive: [{ id, reason: "duplicate", against, note }] });
  expect(refusal(() => applyCuration(p, review(spare, foreign), at(4)))).toMatchObject({ code: "CURATE_NARROWS" });
  applyCuration(p, review(spare, wide), at(5));
  expect(rule(spare)).toMatchObject({ reason: "duplicate", against: wide });
  // One recorded before this check stays as it was.
  const before = rule(odd);
  applyCuration(p, review(odd, foreign), at(6));
  expect(rule(odd)).toMatchObject({ state: "archived", reason: "duplicate", against: before.against! });
});
