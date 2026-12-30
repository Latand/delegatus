import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { ROLLOUT_FILE } from "./rollout";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { memoryDeliveries, type MemoryEngineStart } from "./deliveryLedger";
import { chooseSource } from "./fixtures/source";
import { learnedRulesForLaunchProfile } from "./roleLaunch";
import { storedLeftOutLine } from "./leftOutRules";
import { activeRoleRuleRows } from "./roleViewSource";
import { memorySelection, prepareRoleSelection, roleSelectionCollection, selectionCandidate } from "./roleSelection";
import { applyCuration } from "./curation/apply";
import { claimPass } from "./curation/store";
import { updatePreferences } from "@/lib/telemetry/store";
import { swarmRulesForRole } from "./swarmPack";
import { leaveCorrectionForRole, leaveLessonForConversation, leaveLessonForOperator, leaveLessonForSeat, type LessonAnswerArgs } from "./roleStage";
import { deleteRule, learnedRulesSnapshot, leaveLessons, projectScope, projectView, recordLessonRequest, restoreRule, revertRule, roleMemoryCollection, roleScope } from "./roleStore";
import type { OperatorQuote, RoleMemoryRule } from "./roleTypes";

const PROJECT = "replacement-project", OTHER = "another-project";
const START = Date.parse("2026-10-20T09:00:00.000Z"), DAY = 86_400_000;
const day = (n: number) => new Date(START + n * DAY).toISOString();
const date = (n: number) => day(n).slice(0, 10).replaceAll("-", "");
const why = "An earlier attempt followed the older instruction by mistake.";
const OLDER = "Send every finished report to the project channel before closing the task.";
const NEWER = "Keep finished reports on the task and send nothing to the project channel.";
const UNRELATED = "Read the migration notes before changing a stored table layout.";
let root: string, previous: string | undefined;

beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rule-replacement-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR, ROLLOUT_FILE), JSON.stringify({ version: 1, blockTemporary: false, legacySelection: false }));
  setSystemTime(START);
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
const start = (role = "builder", project = PROJECT, at = new Date().toISOString()) => learnedRulesSnapshot(project, role, Infinity, undefined, false, at);
const given = (...args: Parameters<typeof start>) => start(...args).rules.map(row => row.id);
type Lesson = { scope?: string; role?: string; rule: string; replaces?: string; until?: string };
const answer = ({ scope = "project", ...lesson }: Lesson): LessonAnswerArgs => ({ lesson: { scope, why, ...lesson } });
/** A role outside a pipeline, answering on the operator's correction. */
const agent = (lesson: Lesson, at = day(0), roleId = "builder", conversationId = "fixture-builder") =>
  leaveCorrectionForRole({ project: PROJECT, conversationId, roleId }, { correction: true, ...answer(lesson) }, at).left[0]!;
const spoken = (text: string, at: string): OperatorQuote => ({ text, at, messageRef: "fixture-message", conversationId: "fixture-seat" });
const seatOf = (project = PROJECT) => ({ project, conversationId: "fixture-seat" });
/** The seat, with one operator message it can quote from. */
const seat = (args: LessonAnswerArgs, at = day(0), said?: OperatorQuote, project = PROJECT) =>
  leaveLessonForSeat(seatOf(project), args, at, (_project, _conversation, text) => said && said.text.includes(text) ? { ...said, text } : null).left[0]!;
const operator = (args: LessonAnswerArgs, at = day(0)) => leaveLessonForOperator({ project: PROJECT, conversationId: "fixture-operator" }, args, at).left[0]!;
const refusal = (call: () => unknown) => { try { call(); } catch (error) { return error as Error & { code?: string }; } throw Error("expected a refusal"); };
/** A rule the operator returned to the list, so it is theirs. */
const operatorRule = (text = OLDER, at = 0) => {
  const id = agent({ rule: text }, day(at)).id;
  roleMemoryCollection()!.boundedPatch(1, tx => { tx.put({ ...rule(id), keptByOperatorAt: day(at) }); });
  return id;
};

test("a quoted change returns the old rule, the effective new rule and just the verified words for the operator", () => {
  const older = operatorRule();
  const words = "Stop sending reports and keep them on the board.";
  const quote = spoken("Regarding delivery. " + words + " That is all.", day(1));
  const saved = seat({ ...answer({ rule: NEWER, replaces: older }), operatorQuote: words }, day(2), quote);
  expect(saved.operatorReply).toEqual({ before: OLDER, after: NEWER, quote: words, instruction: expect.stringContaining("next private reply") });
  expect(JSON.stringify(saved.operatorReply)).not.toContain(quote.messageRef);
  expect(JSON.stringify(saved.operatorReply)).not.toContain(quote.conversationId);
  expect(JSON.stringify(projectView(PROJECT))).not.toContain(words);
  expect(start().block).not.toContain(words);
  expect(seat(answer({ rule: UNRELATED }), day(3)).operatorReply).toBeUndefined();
});

test("a quoted replacement reports the wording retained after a duplicate merges", () => {
  const older = operatorRule();
  const other = agent({ rule: NEWER }).id;
  const quote = spoken("Please use the board for finished reports going forward.", day(1));
  const saved = seat({ ...answer({ rule: NEWER.toLowerCase(), replaces: older }), operatorQuote: quote.text }, day(2), quote);
  expect(saved.mergedInto).toBe(other);
  expect(saved.operatorReply).toMatchObject({ before: OLDER, after: NEWER, quote: quote.text });
  expect(saved.operatorReply?.after).toBe(rule(other).rule);
});

test("a project seat acknowledges linking a saved rule and temporarily covering a rule on a quote", () => {
  const older = operatorRule();
  const current = seat(answer({ rule: NEWER }), day(1));
  const quote = spoken("Use the new reporting rule instead of the first one.", day(2));
  const linked = seat({ replace: { id: current.id, replaces: older }, operatorQuote: quote.text }, day(3), quote);
  expect(linked.operatorReply).toMatchObject({ before: OLDER, after: NEWER, quote: quote.text });
  const temporary = spoken("Just for the release, apply the previous reporting rule again.", day(4));
  const saved = seat({ ...answer({ rule: OLDER, replaces: linked.id, until: day(7) }), operatorQuote: temporary.text }, day(5), temporary);
  expect(saved.operatorReply).toMatchObject({ before: NEWER, after: OLDER, quote: temporary.text, until: day(7) });
  expect(rule(linked.id).state).toBe("active");
});

test("a named replacement is in force at the next start, linked both ways, and one restore brings the older rule back", () => {
  const older = agent({ rule: OLDER }).id, other = agent({ rule: UNRELATED }).id;
  expect(given().sort()).toEqual([older, other].sort());
  const saved = agent({ rule: NEWER, replaces: older }, day(1));
  expect(saved).toMatchObject({ state: "active", replaced: older, archived: [older] });
  expect(given().sort()).toEqual([saved.id, other].sort());
  expect(start().block).not.toContain(OLDER);
  expect(rule(older)).toMatchObject({ state: "archived", reason: "contradicted", against: saved.id });
  expect(rule(saved.id).replaces).toEqual([older]);
  const view = projectView(PROJECT).scopes.find(scope => scope.scope === projectScope(PROJECT))!;
  expect(view.active.find(row => row.id === saved.id)?.replaces).toEqual([older]);
  expect(view.left.find(row => row.id === older)).toMatchObject({ reason: "contradicted", against: saved.id });

  restoreRule(older, day(2));
  expect(given().sort()).toEqual([older, other].sort());
  expect(rule(older)).toMatchObject({ state: "active", rule: OLDER, replaces: [saved.id] });
  expect(rule(saved.id)).toMatchObject({ state: "archived", reason: "contradicted", against: older });
  // The undo is itself undone the same way.
  restoreRule(saved.id, day(3));
  expect(given().sort()).toEqual([saved.id, other].sort());
});

test("saving a lesson lists the closest rules in force with their dates, and the saved lesson can then name one", () => {
  const older = operatorRule(), other = agent({ rule: UNRELATED }, day(0)).id;
  agent({ scope: "machine", rule: "Send a finished report to the machine channel after every nightly check." }, day(0));
  const saved = seat(answer({ rule: NEWER }), day(1));
  expect(saved.closest![0]).toEqual({ id: older, rule: OLDER, at: day(0), operator: true });
  // Another level is another scope: its rules are never offered.
  expect(saved.closest!.every(row => [older, other].includes(row.id))).toBe(true);
  expect(saved.closest!.length).toBeLessThanOrEqual(3);
  const mine = agent({ rule: "Close the finished task before writing its report." }, day(1)).id;
  const linked = leaveCorrectionForRole({ project: PROJECT, conversationId: "fixture-builder", roleId: "builder" }, { correction: true, replace: { id: mine, replaces: other } }, day(2)).left[0]!;
  expect(linked).toMatchObject({ id: mine, replaced: other });
  expect(given()).not.toContain(other);
  // Another conversation did not write it and cannot link it.
  expect(refusal(() => leaveCorrectionForRole({ project: PROJECT, conversationId: "someone-else", roleId: "builder" }, { correction: true, replace: { id: mine, replaces: saved.id } }, day(2)))).toMatchObject({ code: "RULE_NOT_READABLE" });
});

test("only the operator's own word replaces a rule the operator holds", () => {
  const older = operatorRule();
  const before = roleMemoryCollection()!.revision();
  const quote = "Stop sending the finished reports to that channel";
  expect(refusal(() => agent({ rule: NEWER, replaces: older }, day(1)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  expect(refusal(() => seat(answer({ rule: NEWER, replaces: older }), day(1)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  expect(refusal(() => seat({ ...answer({ rule: NEWER, replaces: older }), operatorQuote: quote }, day(1)))).toMatchObject({ code: "OPERATOR_QUOTE_NOT_FOUND" });
  // Words from before the guidance cannot take it back.
  expect(refusal(() => seat({ ...answer({ rule: NEWER, replaces: older }), operatorQuote: quote }, day(1), spoken(quote, day(-1))))).toMatchObject({ code: "OPERATOR_WORD_OLDER" });
  expect(roleMemoryCollection()!.revision()).toBe(before);
  expect(given()).toEqual([older]);

  const saved = seat({ ...answer({ rule: NEWER, replaces: older }), operatorQuote: quote }, day(3), spoken(quote, day(2)));
  expect(given()).toEqual([saved.id]);
  expect(rule(saved.id).operatorWord).toEqual({ at: day(2), quote: spoken(quote, day(2)) });
  expect(start().block).toContain(`- [${saved.id}] ${date(2)}* ${NEWER}`);
  // The replacement is now the operator's word as well.
  expect(refusal(() => agent({ rule: "Send only failed reports to the project channel after every run.", replaces: saved.id }, day(4)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  expect(refusal(() => leaveLessonForConversation([], "fixture-stage", { ...answer({ rule: NEWER, replaces: saved.id }), operatorQuote: quote }, day(4)))).toMatchObject({ code: "LESSON_INVALID" });
});

test("the operator's own conversation replaces the operator's rule directly", () => {
  chooseSource("active");
  const older = operatorRule();
  const saved = operator(answer({ rule: NEWER, replaces: older }), day(1));
  expect(given()).toEqual([saved.id]);
  expect(rule(saved.id).operatorWord).toEqual({ at: day(1) });
  expect(refusal(() => agent({ rule: OLDER, replaces: saved.id }, day(2)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
});

test.each([
  ["a replacement", (older: string) => operator(answer({ rule: NEWER, replaces: older }), day(1)).id],
  ["an exception", (older: string) => operator(answer({ rule: NEWER, replaces: older, until: day(9) }), day(1)).id],
  ["a link to a saved lesson", (older: string) => operator({ replace: { id: operator(answer({ rule: NEWER }), day(0)).id, replaces: older } }, day(1)).id],
  ["a rewrite", (older: string) => operator({ rewrite: { id: older, rule: NEWER, why } }, day(1)).id],
  ["a correction", () => operator({ correction: true, ...answer({ rule: NEWER }) }, day(1)).id],
  ["a correction that repeats an agent's lesson", () => { const held = agent({ rule: NEWER }).id; expect(operator({ correction: true, ...answer({ rule: NEWER }) }, day(1)).mergedInto).toBe(held); return held; }],
])("%s in the operator's own conversation is the operator's word, whatever stood there before", (_name, say) => {
  chooseSource("active");
  const id = say(agent({ rule: OLDER }).id), revision = roleMemoryCollection()!.revision();
  expect(start().block).toContain(`- [${id}] ${date(1)}* ${NEWER}`);
  expect(refusal(() => agent({ rule: UNRELATED, replaces: id }, day(2)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  expect(refusal(() => seat({ rewrite: { id, rule: UNRELATED, why } }, day(2)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  const pass = claimPass({ project: PROJECT, repoDir: root, now: START + 2 * DAY })!;
  const scopes = pass.scopes.map(scope => { const held = roleMemoryCollection()!.get(`s:${scope}`); return { scope, revision: held?.kind === "scope" ? held.revision : 0, order: held?.kind === "scope" ? held.active : [] }; });
  const note = "Read beside the other rules.", without = scopes.map(item => ({ ...item, order: item.order.filter(row => row !== id) }));
  const moved = without.map(item => item.scope === "machine" ? { ...item, order: [...item.order, id] } : item);
  for (const edit of [{ scopes, rewrite: [{ id, rule: UNRELATED, note }] }, { scopes: without, archive: [{ id, reason: "stale" as const, note }] }, { scopes: moved, move: [{ id, to: "machine", note }] }]) {
    expect(refusal(() => applyCuration(pass, edit, day(2)))).toMatchObject({ code: "CURATE_DECISION" });
  }
  expect(roleMemoryCollection()!.revision()).toBe(revision);
});

test("a plain lesson from the operator's conversation stays a lesson, and taking a rewrite back takes the mark", () => {
  chooseSource("active");
  const plain = operator(answer({ rule: UNRELATED }), day(0)).id, own = agent({ rule: OLDER }).id;
  expect(start().block).toContain(`- [${plain}] ${date(0)} ${UNRELATED}`);
  const rewritten = operator({ rewrite: { id: own, rule: NEWER, why } }, day(1));
  revertRule(rewritten.version!, day(2));
  expect(start().block).toContain(`- [${own}] ${date(0)} ${OLDER}`);
  expect(agent({ rule: NEWER, replaces: plain }, day(3)).replaced).toBe(plain);
});

test("a newer rule that names no older one cancels nothing", () => {
  const older = operatorRule();
  const saved = agent({ rule: NEWER }, day(5));
  expect(given().sort()).toEqual([older, saved.id].sort());
  expect(rule(older)).toMatchObject({ state: "active", rule: OLDER });
  expect(start().block).toContain(`- [${older}] ${date(0)}* ${OLDER}`);
  expect(start().block).toContain(`- [${saved.id}] ${date(5)} ${NEWER}`);
});

test("two wishes that can both be met both stay in force", () => {
  chooseSource("active");
  const first = operator(answer({ rule: "Write the summary of every finished report in plain words." }), day(0));
  const second = operator(answer({ rule: "Put the exact numbers of every finished report into its table." }), day(1));
  expect(second.closest?.map(row => row.id)).toEqual([first.id]);
  expect(given().sort()).toEqual([first.id, second.id].sort());
});

test.each([
  ["another project", () => seat(answer({ rule: OLDER }), day(0), undefined, OTHER).id, () => given("builder", OTHER)],
  ["the whole machine", () => agent({ scope: "machine", rule: OLDER }).id, () => given()],
  ["another role", () => agent({ scope: "role", role: "maintainer", rule: OLDER }).id, () => given("maintainer")],
  ["this role alone", () => agent({ scope: "role", rule: OLDER }).id, () => given("builder")],
])("a project rule never replaces a rule for %s", (_name, foreign, readers) => {
  const id = foreign();
  expect(refusal(() => agent({ rule: NEWER, replaces: id }, day(1)))).toMatchObject({ code: "RULE_NOT_READABLE" });
  const saved = agent({ rule: NEWER }, day(1)).id;
  const link = () => leaveCorrectionForRole({ project: PROJECT, conversationId: "fixture-builder", roleId: "builder" }, { correction: true, replace: { id: saved, replaces: id } }, day(2));
  expect(refusal(link)).toMatchObject({ code: "RULE_NOT_READABLE" });
  expect(readers()).toContain(id);
  expect(rule(id).state).toBe("active");
});

test("shared practices remain outside the authority of their original project writer", () => {
  const saved = agent({ scope: "role", rule: NEWER }).id;
  const prior = agent({ scope: "role", rule: OLDER }).id;
  const local = roleScope(PROJECT, "builder"), shared = "role:*:builder";
  const store = roleMemoryCollection()!;
  store.boundedPatch(5, tx => {
    const held = tx.get(`s:${local}`);
    if (held?.kind !== "scope") throw Error("missing fixture scope");
    tx.put({ ...held, active: [] });
    tx.put({ ...held, scope: shared });
    for (const id of [saved, prior]) tx.put({ ...rule(id), scope: shared });
  });
  const before = store.revision();
  const link = { id: saved, replaces: prior };
  const writer = { project: PROJECT, conversationId: "fixture-builder", roleId: "builder" };
  expect(refusal(() => leaveCorrectionForRole(writer, { correction: true, replace: link }, day(2)))).toMatchObject({ code: "RULE_NOT_READABLE" });
  expect(store.revision()).toBe(before);
  expect(given().sort()).toEqual([saved, prior].sort());
});

test("a project quote cannot replace or rewrite a machine instruction", () => {
  const older = agent({ scope: "machine", rule: OLDER }).id;
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...rule(older), keptByOperatorAt: day(0) }));
  const saved = agent({ scope: "machine", rule: NEWER }).id;
  const before = roleMemoryCollection()!.revision(), said = "Use only the second layout from now on.";
  for (const answer of [
    { rewrite: { id: older, rule: NEWER, why } },
    { replace: { id: saved, replaces: older } },
    { lesson: { scope: "machine", rule: UNRELATED, replaces: older, why } },
  ]) expect(refusal(() => seat({ ...answer, operatorQuote: said }, day(2), spoken(said, day(1))))).toMatchObject({ code: "RULE_NOT_READABLE" });
  expect(roleMemoryCollection()!.revision()).toBe(before);
  expect(rule(older)).toMatchObject({ rule: OLDER, state: "active" });
});

test("a refused replacement names no rule of a scope the writer did not address", () => {
  const foreign = seat(answer({ rule: OLDER }), day(0), undefined, OTHER).id;
  const mine = agent({ rule: UNRELATED }).id;
  const near = `${foreign.slice(0, -1)}${foreign.endsWith("0") ? "1" : "0"}`;
  const message = refusal(() => agent({ rule: NEWER, replaces: near }, day(1))).message;
  expect(message).not.toContain(foreign);
  const own = `${mine.slice(0, -1)}${mine.endsWith("0") ? "1" : "0"}`;
  expect(refusal(() => agent({ rule: NEWER, replaces: own }, day(1))).message).toContain(mine);
});

test("a stage answer replaces by name and spends its one lesson request", () => {
  const older = agent({ rule: OLDER }).id;
  const source = { project: PROJECT, pipelineId: "lane", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "stage-writer" };
  recordLessonRequest({ ...source, at: day(1) });
  const pipeline = { id: "lane", project: PROJECT, stages: [{ id: "build", kind: "work" }], runs: [{ stageId: "build", attempts: [{ n: 1, conversationId: "stage-writer", effectiveRole: { roleId: "builder" } }] }] } as never;
  const saved = leaveLessonForConversation([pipeline], "stage-writer", answer({ rule: "Close the task once its report has been read." }), day(1)).left[0]!;
  expect(refusal(() => leaveLessonForConversation([pipeline], "stage-writer", answer({ rule: NEWER }), day(1)))).toMatchObject({ code: "LESSON_LIMIT" });
  // The link comes after the answer listed the closest rules, so it needs no second request.
  expect(leaveLessonForConversation([pipeline], "stage-writer", { replace: { id: saved.id, replaces: older } }, day(1)).left[0]).toMatchObject({ replaced: older });
  expect(given()).toEqual([saved.id]);
});

test("a temporary exception stands in for its rule until its end, and the standing rule returns by itself", () => {
  const older = operatorRule();
  const quote = "Until the release keep the reports out of the channel";
  const saved = seat({ ...answer({ rule: NEWER, replaces: older, until: day(3) }), operatorQuote: quote }, day(1), spoken(quote, day(1)));
  expect(saved).toMatchObject({ covers: older, expiresAt: day(3), archived: [] });
  const revision = roleMemoryCollection()!.revision();
  expect(given("builder", PROJECT, day(2))).toEqual([saved.id]);
  expect(start("builder", PROJECT, day(2)).block).toContain(`(until ${day(3).slice(0, 16)}Z)`);
  expect(given("builder", PROJECT, new Date(START + 3 * DAY - 1).toISOString())).toEqual([saved.id]);
  // Nobody writes anything: time alone brings the standing rule back.
  expect(given("builder", PROJECT, day(3))).toEqual([older]);
  expect(given("builder", PROJECT, day(30))).toEqual([older]);
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  expect(rule(older)).toMatchObject({ state: "active", rule: OLDER });
});

test("an exception covers only its own rule, and only from the operator's word when the rule is theirs", () => {
  const older = operatorRule(), other = agent({ rule: UNRELATED }).id;
  expect(refusal(() => agent({ rule: NEWER, replaces: older, until: day(3) }, day(1)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  const quote = "Only for this task keep the reports out of the channel";
  const saved = seat({ ...answer({ rule: NEWER, replaces: older, until: day(3) }), operatorQuote: quote }, day(1), spoken(quote, day(1)));
  expect(given("builder", PROJECT, day(2)).sort()).toEqual([other, saved.id].sort());
  for (const until of [day(0), "2026-10-30", "soon"]) expect(refusal(() => agent({ rule: "Close the finished task before writing its report.", until }, day(1)))).toMatchObject({ code: "LESSON_INVALID" });
  // Equal words that end are not the same rule as words that stay.
  const passing = agent({ rule: UNRELATED, until: day(2) }, day(1));
  expect(passing.mergedInto).toBeUndefined();
  expect(rule(other).expiresAt).toBeUndefined();
  expect(given("builder", PROJECT, day(9)).sort()).toEqual([older, other].sort());
});

const LONGER = "Keep every report on the task until the release is out.";
const during = (n: number) => given("builder", PROJECT, day(n));

test("an exception that replaces another keeps the standing rule out until its own end", () => {
  const standing = agent({ rule: OLDER }).id;
  const first = agent({ rule: NEWER, replaces: standing, until: day(3) }, day(0)).id;
  const second = agent({ rule: LONGER, replaces: first, until: day(5) }, day(1)).id;
  for (const n of [2, 4]) expect(during(n)).toEqual([second]);
  expect(during(5)).toEqual([standing]);
});

test("an exception over an ended one covers only what it names", () => {
  const standing = agent({ rule: OLDER }).id;
  const first = agent({ rule: NEWER, replaces: standing, until: day(1) }, day(0)).id;
  const second = agent({ rule: LONGER, replaces: first, until: day(5) }, day(2)).id;
  expect(during(3).sort()).toEqual([standing, second].sort());
});

test("a repeated text that merges into an active exception takes over the same cover, and never a circle", () => {
  const standing = agent({ rule: OLDER }).id;
  const first = agent({ rule: NEWER, replaces: standing, until: day(3) }, day(0)).id;
  const held = agent({ rule: LONGER, until: day(5) }, day(0)).id;
  expect(agent({ rule: LONGER, replaces: first, until: day(5) }, day(1)).mergedInto).toBe(held);
  for (const n of [2, 4]) expect(during(n)).toEqual([held]);
  expect(during(5)).toEqual([standing]);
  // The active rule that this text repeats is already covering the one it names.
  const revision = roleMemoryCollection()!.revision();
  expect(refusal(() => agent({ rule: NEWER, replaces: held, until: day(3) }, day(1)))).toMatchObject({ code: "LESSON_INVALID" });
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  expect(during(2)).toEqual([held]);
});

const found = (id: string) => activeRoleRuleRows({ project: PROJECT, terms: [id], limit: 5 }).map(row => row.id);
const SAID = "Send every finished report to the channel, as I asked";
const REWORDED = "Send each finished report to the project channel when the task closes.";

test.each<[string, (id: string, other: string) => unknown]>([
  ["the seat's rewrite on their quoted word", id => seat({ rewrite: { id, rule: REWORDED, why }, operatorQuote: SAID }, day(3), spoken(SAID, day(3)))],
  ["the seat's replacement on their quoted word", (id, other) => seat({ replace: { id, replaces: other }, operatorQuote: SAID }, day(3), spoken(SAID, day(3)))],
  ["their own rewrite", id => operator({ rewrite: { id, rule: REWORDED, why } }, day(3))],
  ["their correction that repeats it", id => expect(operator({ correction: true, ...answer({ rule: OLDER }) }, day(3)).mergedInto).toBe(id)],
  ["their replacement of another rule", (id, other) => operator({ replace: { id, replaces: other } }, day(3))],
])("an agent's exception stops covering a rule once it is the operator's word: %s", (_name, say) => {
  chooseSource("active");
  const standing = agent({ rule: OLDER }).id, other = agent({ rule: UNRELATED }).id;
  const passing = agent({ rule: NEWER, replaces: standing, until: day(30) }, day(1)).id;
  setSystemTime(START + 2 * DAY);
  expect(given()).not.toContain(standing);
  expect(found(standing)).toEqual([]);
  say(standing, other);
  setSystemTime(START + 4 * DAY);
  expect(given()).toEqual(expect.arrayContaining([standing, passing]));
  expect(start().block).toContain(`- [${standing}] ${date(3)}* `);
  expect(found(standing)).toEqual([standing]);
  expect(found(passing)).toEqual([passing]);
  expect(given("builder", PROJECT, day(30))).toContain(standing);
});

test("an exception on the operator's word covers their rule until its end, in a start and in search", () => {
  chooseSource("active");
  const standing = operator({ rewrite: { id: agent({ rule: OLDER }).id, rule: REWORDED, why } }, day(1)).id;
  const passing = seat({ ...answer({ rule: NEWER, replaces: standing, until: day(6) }), operatorQuote: SAID }, day(2), spoken(SAID, day(2))).id;
  setSystemTime(START + 4 * DAY);
  expect(given()).toEqual([passing]);
  expect([found(standing), found(passing)]).toEqual([[], [passing]]);
  setSystemTime(START + 6 * DAY);
  expect(given()).toEqual([standing]);
  expect([found(standing), found(passing)]).toEqual([[standing], []]);
});

test("an operator's word merged into a rule before ids were recorded is not covered by a lesson either", () => {
  const standing = agent({ rule: OLDER }).id, word = agent({ rule: UNRELATED }).id;
  const passing = agent({ rule: NEWER, replaces: standing, until: day(9) }, day(1)).id;
  roleMemoryCollection()!.boundedPatch(4, tx => {
    tx.put({ ...rule(word), operatorWord: { at: day(0) }, state: "merged", reason: "duplicate", mergedInto: standing, mergedAt: day(1) });
    tx.put({ ...rule(standing), mergedFrom: [word] });
  });
  expect(during(2)).toEqual(expect.arrayContaining([standing, passing]));
});

test("a lesson over an exception leaves the operator's rule in force, whatever that exception had covered", () => {
  const standing = agent({ rule: OLDER }).id;
  const first = agent({ rule: NEWER, replaces: standing, until: day(3) }, day(0)).id;
  roleMemoryCollection()!.boundedPatch(1, tx => { tx.put({ ...rule(standing), keptByOperatorAt: day(1) }); });
  const second = agent({ rule: LONGER, replaces: first, until: day(5) }, day(2)).id;
  expect(rule(second).covers).toEqual([first]);
  for (const n of [2, 4]) expect(during(n).sort()).toEqual([standing, second].sort());
  expect(during(5)).toEqual([standing]);
  // Naming the operator's rule itself still takes their newer word.
  const last = answer({ rule: "Close the task before anyone sends its report.", replaces: standing, until: day(8) }), quote = "Until the release keep reports on the task";
  const revision = roleMemoryCollection()!.revision();
  expect(refusal(() => seat(last, day(2)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  expect(refusal(() => seat({ ...last, operatorQuote: quote }, day(2), spoken(quote, day(0))))).toMatchObject({ code: "OPERATOR_WORD_OLDER" });
  expect(roleMemoryCollection()!.revision()).toBe(revision);
});

test("a longer exception on the operator's word takes over the cover of their rule, and a lesson cannot", () => {
  const standing = operatorRule(), quote = "Until the release keep reports on the task";
  const first = seat({ ...answer({ rule: NEWER, replaces: standing, until: day(3) }), operatorQuote: quote }, day(1), spoken(quote, day(1))).id;
  const longer = answer({ rule: LONGER, replaces: first, until: day(5) });
  expect(refusal(() => agent({ rule: LONGER, replaces: first, until: day(5) }, day(2)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  expect(refusal(() => seat({ ...longer, operatorQuote: quote }, day(2), spoken(quote, day(0))))).toMatchObject({ code: "OPERATOR_WORD_OLDER" });
  const second = seat({ ...longer, operatorQuote: quote }, day(2), spoken(quote, day(2))).id;
  expect(rule(second).covers).toEqual([first, standing]);
  expect(during(4)).toEqual([second]);
});

test("repeating an active rule while naming the older one puts that rule in force", () => {
  const older = agent({ rule: OLDER }).id, held = agent({ rule: NEWER }, day(1)).id;
  const repeated = agent({ rule: NEWER, replaces: older }, day(2));
  expect(repeated).toMatchObject({ mergedInto: held, replaced: older });
  expect(given()).toEqual([held]);
  expect(rule(older).against).toBe(held);
  expect(rule(held).replaces).toEqual([older]);
  expect(refusal(() => agent({ rule: NEWER, replaces: held }, day(3)))).toMatchObject({ code: "LESSON_INVALID" });
});

test("every delivered rule keeps the date of its original word through edits, and a new word moves it", () => {
  const lesson = agent({ rule: OLDER }, day(0)).id;
  seat({ rewrite: { id: lesson, rule: "Send each finished report to the project channel when the task closes.", why } }, day(6));
  expect(rule(lesson).changedAt).toBe(day(6));
  expect(start().block).toContain(`- [${lesson}] ${date(0)} Send each`);
  const held = operatorRule(UNRELATED, 1), quote = "Read the migration notes and the rollback notes";
  const amended = seat({ rewrite: { id: held, rule: "Read the migration and rollback notes before changing a stored table.", why }, operatorQuote: quote }, day(8), spoken(quote, day(7)));
  expect(start().block).toContain(`- [${held}] ${date(7)}* Read the migration and rollback`);
  // Taking the edit back returns the earlier word with its own date.
  revertRule(amended.version!, day(9));
  expect(start().block).toContain(`- [${held}] ${date(1)}* ${UNRELATED}`);
});

test("a split part and an imported rule show when their words were written", () => {
  const id = agent({ rule: OLDER }).id;
  roleMemoryCollection()!.boundedPatch(8, tx => {
    const base = rule(id), scope = tx.get(`s:${projectScope(PROJECT)}`);
    if (scope?.kind !== "scope") throw Error("missing scope");
    tx.put({ ...base, id: "r_00000000000000a1", rule: UNRELATED, splitFrom: id, splitAt: day(4), createdAt: day(4), changedAt: day(4) });
    tx.put({ ...base, id: "r_00000000000000a2", rule: NEWER, createdAt: day(5), changedAt: day(5),
      source: { origin: "import", project: PROJECT, occurrences: [{ writtenAt: day(-40) }, { writtenAt: day(-50) }] } as never });
    tx.put({ ...scope, active: [...scope.active, "r_00000000000000a1", "r_00000000000000a2"] });
  });
  expect(start().block).toContain(`- [r_00000000000000a1] ${date(0)} `);
  expect(start().block).toContain(`- [r_00000000000000a2] ${date(-50)} `);
});

const profile = { learnedRules: { project: PROJECT, roleId: "builder" } };
const attempt = (n = 1): MemoryEngineStart => ({ engine: "codex", conversationId: "resumed-conversation", cwd: root, home: path.join(root, "home"), nativeMemoryEnabled: false, attempt: { pipelineId: "resumed-lane", stageId: "build", attempt: n } });
const NOTICE = "Replaced since these rules were first given:";

test("a resumed attempt keeps its first text and learns in one line which rule was replaced", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const older = agent({ rule: OLDER }).id, other = agent({ rule: UNRELATED }).id;
    const first = (await learnedRulesForLaunchProfile(profile, attempt()))!;
    expect(first).not.toContain(NOTICE);
    const stored = () => JSON.stringify(roleSelectionCollection()!.snapshot());
    const frozen = stored(), delivered = memoryDeliveries().at(-1)!.delivery.rules;
    const saved = agent({ rule: NEWER, replaces: older }, day(1));
    setSystemTime(START + DAY);
    const resumed = (await learnedRulesForLaunchProfile(profile, attempt()))!;
    expect(resumed.startsWith(first)).toBe(true);
    const added = resumed.slice(first.length).trim().split("\n");
    expect(added).toHaveLength(1);
    expect(added[0]).toContain(`${older} by ${saved.id}`);
    expect(added[0]).not.toContain(other);
    expect(resumed).not.toContain(NEWER);
    expect(stored()).toBe(frozen);
    expect(memoryDeliveries().at(-1)!.delivery.rules).toEqual(delivered);
    // A new attempt starts from what is in force now.
    const fresh = (await learnedRulesForLaunchProfile(profile, attempt(2)))!;
    expect(fresh).toContain(NEWER);
    expect(fresh).not.toContain(OLDER);
    expect(fresh).not.toContain(NOTICE);
    // A chain is followed to the rule that holds, and a restore ends the notice.
    const last = agent({ rule: "Send a finished report to its reader and leave the channel alone.", replaces: saved.id }, day(1));
    expect(await learnedRulesForLaunchProfile(profile, attempt())).toContain(`${older} by ${last.id}`);
    restoreRule(saved.id, day(1)); restoreRule(older, day(1));
    expect(await learnedRulesForLaunchProfile(profile, attempt())).toBe(first);
  } finally { warn.mockRestore(); }
});

test("a resumed attempt learns of an exception, and of the standing rule once the exception ended", async () => {
  const older = agent({ rule: OLDER }).id;
  await learnedRulesForLaunchProfile(profile, attempt());
  const saved = agent({ rule: NEWER, replaces: older, until: day(3) }, day(1));
  setSystemTime(START + 2 * DAY);
  expect(await learnedRulesForLaunchProfile(profile, attempt())).toContain(`${older} by ${saved.id}`);
  const during = (await learnedRulesForLaunchProfile(profile, attempt(2)))!;
  expect(during).not.toContain(NOTICE);
  setSystemTime(START + 4 * DAY);
  expect(await learnedRulesForLaunchProfile(profile, attempt())).not.toContain(NOTICE);
  const ended = (await learnedRulesForLaunchProfile(profile, attempt(2)))!;
  expect(ended.startsWith(during)).toBe(true);
  expect(ended).toContain(`${saved.id} by ${older}`);
  // The ended exception may leave the list for room; the notice stays.
  roleMemoryCollection()!.boundedPatch(1, tx => { tx.put({ ...rule(saved.id), state: "archived", reason: "budget" }); });
  expect(await learnedRulesForLaunchProfile(profile, attempt(2))).toBe(ended);
});

test("a resumed attempt is not told that a lesson took over a rule the operator has since spoken for", async () => {
  const standing = agent({ rule: OLDER }).id;
  const first = (await learnedRulesForLaunchProfile(profile, attempt()))!;
  const passing = agent({ rule: NEWER, replaces: standing, until: day(30) }, day(1)).id;
  setSystemTime(START + 2 * DAY);
  expect(await learnedRulesForLaunchProfile(profile, attempt())).toContain(`${standing} by ${passing}`);
  seat({ rewrite: { id: standing, rule: REWORDED, why }, operatorQuote: SAID }, day(3), spoken(SAID, day(3)));
  setSystemTime(START + 4 * DAY);
  expect(await learnedRulesForLaunchProfile(profile, attempt())).toBe(first);
  // An exception on their own word is still announced.
  const word = seat({ ...answer({ rule: LONGER, replaces: standing, until: day(9) }), operatorQuote: SAID }, day(4), spoken(SAID, day(4))).id;
  expect(await learnedRulesForLaunchProfile(profile, attempt())).toContain(`${standing} by ${word}`);
});

test("a resumed attempt is told of a successor only when it stands at one of its own levels", async () => {
  const older = agent({ rule: OLDER }).id;
  const first = (await learnedRulesForLaunchProfile(profile, attempt()))!;
  const foreign = agent({ scope: "role", role: "maintainer", rule: NEWER }, day(1)).id, wide = agent({ scope: "machine", rule: NEWER }, day(1)).id;
  const against = (id: string) => roleMemoryCollection()!.boundedPatch(1, tx => { tx.put({ ...rule(older), state: "archived", reason: "contradicted", against: id }); });
  against(foreign);
  expect(await learnedRulesForLaunchProfile(profile, attempt())).toBe(first);
  against(wide);
  expect(await learnedRulesForLaunchProfile(profile, attempt())).toContain(`${older} by ${wide}`);
});

/** The rule lines of a block, by id. */
const lines = (block: string) => Object.fromEntries([...block.matchAll(/^- \[([^\]]+)\] .*$/gmu)].map(found => [found[1], found[0]]));
const notices = (block: string) => { const all = block.split("\n"); return [...all.slice(1, all.indexOf("")), all.at(-1)]; };
const SPLIT = "r_00000000000000c1", ADOPTED = "r_00000000000000c2", MERGED = "r_00000000000000c3", SOURCE = "r_00000000000000c4";
/** Rules whose stored row alone does not say when their word was given or that it is the operator's. */
function inheritedRules(extra = 0): string {
  const base = agent({ rule: OLDER }).id;
  roleMemoryCollection()!.boundedPatch(16 + extra, tx => {
    const row = rule(base), scope = tx.get(`s:${projectScope(PROJECT)}`);
    if (scope?.kind !== "scope") throw Error("missing scope");
    const put = (id: string, text: string, fields: Partial<RoleMemoryRule>) => tx.put({ ...row, id, rule: text, createdAt: day(6), changedAt: day(6), ...fields });
    const form = { origin: "decision", project: PROJECT, reviewId: "pr_1", author: "typed", roleId: null, fixRound: false } as const;
    put(SPLIT, "Name the reader of every finished report in its first line.", { splitFrom: base, splitAt: day(6) });
    put(ADOPTED, "Ask before a finished report leaves this machine.", { source: form });
    put(SOURCE, UNRELATED, { source: form, wordAt: day(2), state: "merged", reason: "duplicate", mergedInto: MERGED, mergedAt: day(7) });
    put(MERGED, UNRELATED, { mergedFrom: [SOURCE] });
    const filler = Array.from({ length: extra }, (_, n) => `r_${(0xd000 + n).toString(16).padStart(16, "0")}`);
    filler.forEach((id, n) => put(id, `Check sample ${n} ${"\u754c".repeat(270)}`, {}));
    // Best last: the filler is what a cut block loses first.
    tx.put({ ...scope, active: [...filler, base, SPLIT, ADOPTED, MERGED] });
  });
  return base;
}
/** A block as the release before dates stored it. */
const undated = (block: string) => block.replace(/^(- \[[^\]]+\] )(?:\d{4}-\d{2}-\d{2}|\d{8})\*? /gmu, "$1").split("\n").filter(line => !line.startsWith("Each rule shows")).join("\n");

test.each([["dated", false], ["frozen before the upgrade", true]])("a %s attempt that loses a rule keeps every other line and notice as first given", async (_name, old) => {
  const base = inheritedRules();
  setSystemTime(START + 8 * DAY);
  let first = (await learnedRulesForLaunchProfile(profile, attempt()))!;
  expect(lines(first)[SPLIT]).toContain(date(0));
  expect(lines(first)[MERGED]).toContain(`${date(2)}* `);
  if (old) {
    first = undated(first);
    const store = roleSelectionCollection()!;
    try { store.boundedPatch(2, tx => tx.put({ ...tx.get(JSON.stringify(["resumed-lane", "build", 1]))!, block: first })); } finally { store.close(); }
  }
  deleteRule(base, day(8));
  const resumed = (await learnedRulesForLaunchProfile(profile, attempt()))!;
  const { [base]: gone, ...rest } = lines(first);
  expect(gone).toContain(OLDER);
  expect(lines(resumed)).toEqual(rest);
  expect(notices(resumed)).toEqual(notices(first));
  if (old) for (const line of Object.values(lines(resumed))) expect(line).not.toMatch(/\] (?:\d{4}-|\d{8})/u);
  expect(await learnedRulesForLaunchProfile(profile, attempt())).toBe(resumed);
});

test.each([["shadow", 0], ["oversized", 60]])("a stored %s row keeps the lines it delivers as first given", async (kind, extra) => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    inheritedRules(extra);
    await prepareRoleSelection();
    const key = attempt().attempt!, whole = selectionCandidate(key, start());
    const chosen = [SPLIT, ADOPTED, MERGED];
    const stored = kind === "shadow" ? { ...whole, shadow: true, selector: "bm25" as const, shadowIds: chosen, reason: "bm25" } : { ...whole, selector: "bm25" as const, mode: "bm25" as const, reason: "bm25" };
    const store = roleSelectionCollection()!;
    try { store.boundedPatch(2, tx => tx.put(stored)); } finally { store.close(); }
    const resumed = (await learnedRulesForLaunchProfile(profile, attempt()))!, first = lines(whole.block), next = lines(resumed);
    expect(Object.keys(next).length).toBeLessThan(Object.keys(first).length);
    for (const id of chosen) expect(next[id]).toBe(first[id]);
    for (const [id, line] of Object.entries(next)) expect(line).toBe(first[id]);
    // The first notices stay; the one new line counts the rules this smaller start leaves out.
    const left = Object.keys(first).length - Object.keys(next).length;
    expect(storedLeftOutLine(whole.block)).toBe("");
    expect(storedLeftOutLine(resumed)).toStartWith(`Left out of this block: ${left} more active rule`);
    expect(notices(resumed).filter(line => line !== storedLeftOutLine(resumed))).toEqual(notices(whole.block));
    expect(Buffer.byteLength(resumed)).toBeLessThanOrEqual(24_000);
    expect(memorySelection(key)).toMatchObject({ shadow: false, block: resumed });
  } finally { warn.mockRestore(); }
});

test("switching swarm rules off leaves the other lines of a frozen attempt as first given", async () => {
  updatePreferences({ swarmRules: true });
  inheritedRules();
  const first = (await learnedRulesForLaunchProfile(profile, attempt()))!;
  updatePreferences({ swarmRules: false });
  const resumed = (await learnedRulesForLaunchProfile(profile, attempt()))!;
  const swarm = new Set(swarmRulesForRole("builder").map(row => row.id));
  expect(first).toContain("Swarm rules");
  expect(resumed).not.toContain("Swarm rules");
  expect(lines(resumed)).toEqual(Object.fromEntries(Object.entries(lines(first)).filter(([id]) => !swarm.has(id))));
  expect(notices(resumed)).toEqual(notices(first));
});

test("a stored rule from before replacements existed reads and is delivered as it was", () => {
  const scope = roleScope(PROJECT, "builder"), id = "r_00000000000000b1";
  roleMemoryCollection(true)!.boundedPatch(2, tx => {
    tx.put({ kind: "rule", id, scope, rule: OLDER, why, state: "active", hints: [], source: { project: PROJECT, pipelineId: "old-lane", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "old-writer" }, createdAt: day(-9), changedAt: day(-2) });
    tx.put({ kind: "scope", scope, revision: 1, active: [id], history: [] });
  });
  expect(given()).toEqual([id]);
  expect(start().block).toContain(`- [${id}] ${date(-9)} ${OLDER}`);
});

test("restoring does not displace a successor that has since taken in other rules", () => {
  const older = agent({ rule: OLDER }).id, saved = agent({ rule: NEWER, replaces: older }, day(1)).id, taken = agent({ rule: UNRELATED }, day(1)).id;
  roleMemoryCollection()!.boundedPatch(4, tx => { tx.put({ ...rule(saved), mergedFrom: [taken] }); });
  restoreRule(older, day(2));
  expect(given()).toEqual(expect.arrayContaining([older, saved]));
  expect(rule(saved).replaces).toEqual([]);
});

test("a lesson from a stage without a link leaves the operator's rule and its text alone", () => {
  const older = operatorRule();
  const source = { project: PROJECT, pipelineId: "later-lane", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "later-writer" };
  recordLessonRequest({ ...source, at: day(9) });
  const lesson = leaveLessons({ request: source, source, lessons: [{ scope: "project", rule: NEWER, why }], none: null, now: day(9) }).left[0]!;
  expect(lesson.closest?.map(row => row.id)).toEqual([older]);
  expect(given().sort()).toEqual([older, lesson.id].sort());
});
