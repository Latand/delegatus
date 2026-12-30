import { initializeStateCollections } from "@/lib/state/sqliteStateStore";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { POST as changeRule } from "@/app/api/role-memory/route";
import { NextRequest } from "next/server";
import { agentRegistry, closeAgentRegistryForTests } from "@/lib/agent/registry";
import { updateOperatorSettings } from "@/lib/operator/settings";
import { teamStore } from "@/lib/team/store";
import { selfFile } from "@/lib/links/self";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { readLegatusDecisions } from "@/lib/prototypeReview/legatusDecisions";
import { decidePrototype } from "@/lib/prototypeReview/decision";
import { findSeatRound, insertSeatRound, mutateSeatRound } from "@/lib/prototypeReview/seatRounds";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import { prototypeWorld } from "@/lib/prototypeReview/world";
import { loadPrototypeTask, saveTasks, TASKS_FILE } from "@/lib/tasks/store";
import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { GET as searchMemory, POST as openMemory } from "@/app/api/search/memory/route";
import { legatusDecisionRule } from "../legatusCitation";
import { confirmMemoryDelivery, type MemoryDeliveryReceipt } from "../deliveryLedger";
import { learnedRulesForLaunchProfile, roleMemoryProfileForIdentity } from "../roleLaunch";
import { alwaysOn } from "../roleSelect";
import { ruleLine } from "../roleConsolidate";
import { drainRoleHistory } from "../roleHistoryDrain";
import { chooseSource } from "../fixtures/source";
import { leaveCorrectionForRole, leaveLessonForConversation, leaveLessonForOperator, leaveLessonForSeat } from "../roleStage";
import { deleteRule, restoreRule, revertRule, leaveLessons, recordLessonRequest, versionedRule, projectScope, projectView, roleMemoryCollection, roleScope } from "../roleStore";
import { CURATION_INTERVAL_MS, ROLE_MEMORY_BOUNDS, type RoleMemoryRule } from "../roleTypes";
import { applyCuration, revertCuratorPass, type CurationApply } from "./apply";
import { LEGATUS_SCOPE, decisionRuleSource, findOperatorQuote, selectDecisionEvidence } from "./decisionEvidence";
import { readCuration } from "./read";
import { claimPass, curationStatus, patchPass, readPass } from "./store";
import { settle } from "./admission";
import { defaultSeatTickSources } from "@/lib/monitor/seatTickSources";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
const ROLE_MEMORY_BOUND = ROLE_MEMORY_BOUNDS.project;

const START = Date.parse("2026-10-11T08:00:00.000Z");
const at = (delta = 0) => new Date(START + delta).toISOString();
const project = "project-review";
const formProject = "project-design";
const serviceProject = "legatus:fixture-install";
const conversation = "conversation_legatus_test";
const why = "Earlier decisions repeatedly favored the established review surface.";
const rule = "Use the existing review surface when it can present the complete choice.";
const words = "Keep the existing review surface.";
let sandbox: string;
let previousState: string | undefined;

beforeEach(() => {
  previousState = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "decision-evidence-"));
  process.env.LLV_STATE_DIR = sandbox;
  setSystemTime(START);
});

afterEach(() => {
  closeAgentRegistryForTests();
  setCallerConversationResolverForTests(null);
  setSystemTime();
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// A memory open with the headers the MCP control client puts on the wire. The
// route's write fence refuses a request whose Host it cannot admit.
const memoryOpenRequest = (body: unknown, headers: Record<string, string> = {}) => new Request("http://localhost/api/search/memory", {
  method: "POST", headers: { host: "localhost", origin: "http://localhost", "sec-fetch-site": "same-origin", ...headers }, body: JSON.stringify(body),
});

function startSeat() {
  fs.mkdirSync(path.dirname(selfFile()), { recursive: true });
  fs.writeFileSync(selfFile(), JSON.stringify({ v: 1, installId: "fixture-install", label: "Fixture", publicUrl: null }));
  const intent = { project: serviceProject, clientRequestId: "designate-fixture", conversationId: conversation };
  beginOrchestratorSeatIntent({ ...intent, mandate: "Review the saved operator choices.", mode: "existing", now: at() });
  completeOrchestratorSeatIntent({ ...intent, path: null, now: at(1) });
}

function form(number: number, options = { title: `Review ${number}` }) {
  const id = `pr_${number.toString(16).padStart(32, "0")}`;
  const round: PrototypeReviewRound = { id, project: formProject, taskId: null, title: options.title,
    createdAt: at(), source: { conversationId: null }, publicationKey: `form-${number}`, inputDigest: "fixture", variants: [],
    questions: [{ id: "place", text: "Where does the choice belong?", options: [{ label: "Existing view", recommended: true }, { label: "Separate view" }] }] };
  insertSeatRound(round);
  return round;
}

function answer(round: PrototypeReviewRound, option: number, comment: string, stamp: number) {
  setSystemTime(START + stamp);
  const world = { ...prototypeWorld, orchestrator: () => null };
  expect(decidePrototype({ kind: "operator-in-process", authorize() {} }, null,
    { reviewId: round.id, chosen: [], answers: [{ questionId: "place", options: [option] }], comment }, world)).toBe(true);
}

function lesson() {
  return leaveLessonForSeat({ project: serviceProject, roleId: "legatus", conversationId: conversation },
    { lesson: { scope: "role", rule, why, author: "typed", origin: "decision" } }, at()).left[0]!;
}

function activeRule(id: string): RoleMemoryRule {
  const row = roleMemoryCollection()?.get(`r:${id}`);
  if (row?.kind !== "rule") throw Error("missing fixture rule");
  return row;
}

function order(scope: string, ...ids: string[]): CurationApply["scopes"] {
  const held = roleMemoryCollection()?.get(`s:${scope}`);
  return [{ scope, revision: held?.kind === "scope" ? held.revision : 0, order: [...(held?.kind === "scope" ? held.active : []), ...ids] }];
}

test("curation ranks operator answers, attributes literal quotes, runs privacy hints, and replays one write", async () => {
  lesson();
  const typed = form(1), changed = form(2), recommended = form(3), agent = form(4), legatus = form(5);
  answer(typed, 0, words, 1);
  answer(changed, 1, "", 2);
  answer(recommended, 0, "", 3);
  answer(agent, 1, words, 4);
  answer(legatus, 1, words, 5);
  mutateSeatRound(agent.id, round => { round.decision!.decidedBy = { kind: "agent", conversationId: "conversation_agent" }; });
  mutateSeatRound(legatus.id, round => { round.decision!.decidedBy = { kind: "legatus", conversationId: conversation }; });

  // A host can curate its own existing lessons and a form from another project.
  const pass = claimPass({ project: serviceProject, now: START + 6, repoDir: null })!;
  expect(pass.decisionEvidence?.map(ref => "reviewId" in ref && ref.reviewId)).toEqual([typed.id, changed.id, recommended.id]);
  const index = await readCuration(pass);
  expect(index.decisions).toMatchObject({ scope: "decisions", count: 3 });
  const page = await readCuration(pass, "decisions");
  expect(page.decisions[0]).toMatchObject({ text: [words], context: expect.stringContaining("Existing view") });

  const [first, next] = pass.decisionEvidence!;
  const live = patchPass(pass.id, { conversationId: "conversation_curator", state: "running" })!;
  const clue = ["fixture", "example.invalid"].join("@");
  const scope = projectScope(formProject);
  const input: CurationApply = {
    scopes: [...order(LEGATUS_SCOPE, `decision:${first!.id}`), ...order(scope, `decision:${next!.id}`)],
    adoptDecision: [
      { evidence: first!.id, quote: "existing review surface", to: LEGATUS_SCOPE, rule, why: `${why} ${clue}`, note: why },
      { evidence: next!.id, quote: "Separate view", to: scope, rule: "Confirm the reason for making a new surface before building it.", why, note: why },
    ],
  };
  const operation = { pass: live.id, conversationId: live.conversationId!, project: live.project,
    requestId: "curate-once", digest: "b".repeat(64), assertCurrent() {} };
  const result = applyCuration(live, input, at(7), { operation });
  expect(applyCuration(live, input, at(8), { operation })).toEqual(result);
  const t = activeRule(first!.id), c = activeRule(next!.id);
  expect(t.source).toMatchObject({ origin: "decision", project: formProject, reviewId: typed.id, author: "typed" });
  expect(t.hints).toContain("email_address");
  expect(c.source).toMatchObject({ origin: "decision", project: formProject, reviewId: changed.id, author: "clicked" });
  expect([...alwaysOn([c, t])]).toEqual([t.id]);
  expect(projectView(formProject).scopes.find(s => s.scope === LEGATUS_SCOPE)?.active[0]).toMatchObject({ decisionAuthor: "typed" });

  const revision = roleMemoryCollection()?.revision();
  expect(() => applyCuration(live, { ...input, scopes: order(LEGATUS_SCOPE), adoptDecision: input.adoptDecision!.slice(0, 1) }, at(9)))
    .toThrow("already has a rule");
  expect(roleMemoryCollection()?.revision()).toBe(revision);
  patchPass(live.id, { state: "succeeded", endedAt: at(10) });
  const later = claimPass({ project: serviceProject, now: START + CURATION_INTERVAL_MS + 20, repoDir: null })!;
  expect(later.decisionEvidence).toEqual([]);
});

test.each([projectScope(formProject), LEGATUS_SCOPE])("only the operator can amend adopted guidance in %s", scope => {
  lesson();
  chooseSource("active");
  const round = form(30);
  answer(round, 0, words, 1);
  const pass = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  const ref = pass.decisionEvidence![0]!;
  applyCuration(pass, { scopes: order(scope, `decision:${ref.id}`), adoptDecision: [
    { evidence: ref.id, quote: words, to: scope, rule, why, note: why },
  ] }, at(3));
  const revision = roleMemoryCollection()!.revision();
  const amendment = { rewrite: { id: ref.id, rule: "Check the current review surface before applying the saved preference.", why } };
  expect(() => leaveLessonForSeat({ project: formProject, roleId: "legatus", conversationId: conversation },
    amendment, at(4))).toThrow("only the operator can amend");
  expect(activeRule(ref.id)).toMatchObject({ state: "active", rule, changedAt: at(3) });
  expect(alwaysOn([activeRule(ref.id)])).toContain(ref.id);
  expect(roleMemoryCollection()!.revision()).toBe(revision);

  const stage = { project: formProject, roleId: "builder", fixRound: false, pipelineId: "sample", stageId: "build", attempt: 1, conversationId: "fixture-stage" };
  recordLessonRequest({ ...stage, at: at(4) });
  const beforeStage = roleMemoryCollection()!.revision();
  expect(() => leaveLessons({ source: stage, request: stage, ...amendment, lessons: [], none: null, now: at(4) })).toThrow(scope === LEGATUS_SCOPE ? "active readable rule" : "only the operator can amend");
  expect(roleMemoryCollection()!.revision()).toBe(beforeStage);

  expect(() => leaveLessonForOperator({ project: "unrelated-project", conversationId: "fixture-operator" }, amendment, at(5)))
    .toThrow("active readable rule");
  expect(roleMemoryCollection()!.revision()).toBe(beforeStage);
  leaveLessonForOperator({ project: formProject, conversationId: "fixture-operator" }, amendment, at(5));
  const receipt = roleMemoryCollection()!.get(`s:${scope}`);
  expect(receipt?.kind === "scope" && receipt.history.at(-1)).toMatchObject({
    by: "operator", at: at(5), rewritten: [{ id: ref.id, version: activeRule(ref.id).versions![0] }],
  });
  expect(curationStatus(formProject, START + 6).newLessons).toBe(0);
  const current = activeRule(ref.id);
  expect(current).toMatchObject({ rule: amendment.rewrite.rule, source: { author: "typed" }, wordingRevision: { by: "operator" } });
  const view = projectView(formProject).scopes.find(item => item.scope === scope)!.active.find(item => item.id === ref.id)!;
  expect(view.versions).toEqual([expect.objectContaining({ decisionAuthor: "typed", rule })]);
  expect(view.revisedBy?.by).toBe("operator");
  expect(view.awaitingCuration).toBe(false);
  expect(view).not.toHaveProperty("decisionAuthor");
});

test.each([projectScope(formProject), LEGATUS_SCOPE])("a verified owner quote can amend only project-local guidance, audited and reversible (%s)", async scope => {
  const shared = scope === LEGATUS_SCOPE;
  const recipient = shared ? serviceProject : formProject;
  const role = shared ? "legatus" as const : "orchestrator" as const;
  lesson();
  chooseSource("active");
  startSeat();
  const registry = agentRegistry();
  const seatConversation = registry.ensureConversation("codex", path.join(sandbox, "legatus-quote.jsonl"), "fixture-account");
  const intent = { project: recipient, clientRequestId: "rotate-quote-fixture", conversationId: seatConversation.id };
  beginOrchestratorSeatIntent({ ...intent, mandate: "Review the saved operator choices.", mode: "existing", now: at(2) });
  completeOrchestratorSeatIntent({ ...intent, path: null, now: at(3) });
  const send = (key: string, text: string, origin: NonNullable<Parameters<typeof registry.holdDelivery>[6]>["origin"], atMs: number, delivered = true) => {
    setSystemTime(START + atMs);
    const delivery = registry.holdDelivery(seatConversation.id, text, key, "text", [], null, { operationId: `send-${key}`, origin });
    if (delivered) registry.recordDeliveryOutcome(delivery.id, "delivered");
  };
  const spoken = "I never meant that. Show the separate view first,\n  and keep the existing surface only for small choices.";
  send("operator-word", spoken, { kind: "operator" }, 4);
  send("agent-word", "Show the separate view first for every review.", { kind: "agent", role: "builder" }, 5);
  send("pending-word", "Always open the separate view before each choice.", { kind: "operator" }, 6, false);

  const round = form(31);
  // The form was answered before the operator spoke in chat; the later word holds.
  answer(round, 0, words, 1);
  const pass = claimPass({ project: serviceProject, now: START + 8, repoDir: null })!;
  const ref = pass.decisionEvidence!.find(item => "reviewId" in item && item.reviewId === round.id)!;
  applyCuration(pass, { scopes: order(scope, `decision:${ref.id}`), adoptDecision: [
    { evidence: ref.id, quote: words, to: scope, rule, why, note: why },
  ] }, at(9));
  const seat = { project: recipient, roleId: role, conversationId: seatConversation.id };
  const amended = "Show the separate view first; keep the existing surface for small choices only.";
  const amendment = { rewrite: { id: ref.id, rule: amended, why: "The operator asked in chat to narrow the earlier form answer." } };
  const unchanged = roleMemoryCollection()!.revision();
  const refusal = (call: () => unknown) => { try { call(); } catch (error) { return error as Error & { code?: string }; } throw Error("expected a refusal"); };

  // Without a quote the seat is refused, and the refusal names the form behind the rule.
  const plain = refusal(() => leaveLessonForSeat(seat, amendment, at(10), findOperatorQuote));
  expect(plain).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  expect(plain.message).toContain(`form ${round.id}`);
  if (shared) expect(plain.message).not.toContain("operatorQuote");
  else expect(plain.message).toContain("operatorQuote");
  // Words the operator never sent to a seat of this project prove nothing.
  for (const quote of ["Show the separate view first for every review.", "Always open the separate view before each choice.", "keep the existing surface for every choice"]) {
    expect(refusal(() => leaveLessonForSeat(seat, { ...amendment, operatorQuote: quote }, at(10), findOperatorQuote))).toMatchObject({ code: "OPERATOR_QUOTE_NOT_FOUND" });
  }
  expect(refusal(() => leaveLessonForSeat({ ...seat, conversationId: "conversation_other_seat" }, { ...amendment, operatorQuote: "Show the separate view first" }, at(10), findOperatorQuote)))
    .toMatchObject({ code: "OPERATOR_QUOTE_NOT_FOUND" });
  expect(refusal(() => leaveLessonForSeat(seat, { ...amendment, operatorQuote: "never meant" }, at(10), findOperatorQuote))).toMatchObject({ code: "LESSON_INVALID" });
  expect(refusal(() => leaveLessonForSeat(seat, { lesson: { scope: "project", rule: amended, why }, operatorQuote: "Show the separate view first" }, at(10), findOperatorQuote))).toMatchObject({ code: "LESSON_INVALID" });
  // Only a seat may carry the operator's word: stages, roles and the operator's own conversation are refused.
  expect(refusal(() => leaveLessonForConversation([], "fixture-stage", { ...amendment, operatorQuote: "Show the separate view first" }, at(10)))).toMatchObject({ code: "LESSON_INVALID" });
  expect(refusal(() => leaveCorrectionForRole({ project: serviceProject, conversationId: "fixture-role", roleId: "builder" }, { correction: true, lesson: { scope: "project", rule: amended, why }, operatorQuote: "Show the separate view first" }, at(10)))).toMatchObject({ code: "LESSON_INVALID" });
  expect(refusal(() => leaveLessonForOperator({ project: formProject, conversationId: "fixture-operator" }, { ...amendment, operatorQuote: "Show the separate view first" }, at(10)))).toMatchObject({ code: "LESSON_INVALID" });
  expect(activeRule(ref.id)).toMatchObject({ rule, state: "active" });
  expect(roleMemoryCollection()!.revision()).toBe(unchanged);

  // Forwarded words, code, previous assistant output and a signed-in member's
  // message never establish a new operator instruction.
  const forwarded = "Choose the long form for all future cases.";
  send("pasted", "> " + forwarded, { kind: "operator" }, 7);
  const attached = "Every page should include a large heading.";
  send("code", "```\n" + attached + "\n```", { kind: "operator" }, 8);
  const memberText = "Always display the original page for comparisons.";
  send("member-word", memberText, { kind: "operator" }, 9);
  const member = { id: "m_member", name: "Fixture", role: "member", status: "active", color: "teal", telegram: null, createdAt: at(), createdBy: "claim", revokedAt: null } as const;
  const store = teamStore();
  store.insertMember(member);
  store.recordMessageAuthor({ clientMessageId: "member-word", conversationId: seatConversation.id, memberId: member.id, at: at(9), textDigest: null });
  for (const text of [forwarded, attached, memberText]) expect(findOperatorQuote(recipient, seatConversation.id, text)).toBeNull();
  expect(findOperatorQuote(recipient, seatConversation.id, spoken, () => [{ text: spoken, at: at(1) }])).toBeNull();

  // Whitespace collapses in the exact quote. It confers no shared role authority.
  const quote = "Show the separate view first, and keep the existing surface only for small choices.";
  expect(findOperatorQuote(recipient, seatConversation.id, quote)).toMatchObject({ at: at(4), messageRef: "send-operator-word" });
  if (shared) {
    expect(refusal(() => leaveLessonForSeat(seat, { ...amendment, operatorQuote: quote }, at(11), findOperatorQuote))).toMatchObject({ code: "RULE_NOT_READABLE" });
    expect(roleMemoryCollection()!.revision()).toBe(unchanged);
    expect(activeRule(ref.id)).toMatchObject({ rule, state: "active" });
    return;
  }
  const written = leaveLessonForSeat(seat, { ...amendment, operatorQuote: quote }, at(11), findOperatorQuote).left[0]!;
  expect(written).toMatchObject({ action: "rewrite", id: ref.id, scope,
    operatorReply: { before: rule, after: amended, quote, instruction: expect.stringContaining("next private reply") } });
  const current = activeRule(ref.id);
  const evidence = { text: quote, messageRef: "send-operator-word", conversationId: seatConversation.id, at: at(4) };
  expect(current).toMatchObject({ rule: amended, source: { origin: "decision", reviewId: round.id },
    revisedBy: { by: "agent", at: at(11), source: { origin: "seat", roleId: role, conversationId: seatConversation.id }, operatorQuote: evidence },
    wordingRevision: { operatorQuote: evidence } });
  const receipt = roleMemoryCollection()!.get(`s:${scope}`);
  expect(receipt?.kind === "scope" && receipt.history.at(-1)).toMatchObject({ by: "agent", at: at(11), rewritten: [{ id: ref.id, version: written.version }] });
  const version = roleMemoryCollection()!.get(`r:${written.version}`);
  expect(version).toMatchObject({ rule, state: "archived", reason: "rewritten", versionOf: ref.id });

  // The rule record shows where the operator decision came from and the word that changed it.
  const view = projectView(recipient).scopes.find(item => item.scope === scope)!.active.find(item => item.id === ref.id)!;
  expect(view).toMatchObject({ operatorAccepted: true, decision: { reviewId: round.id }, rule: amended,
    revisedBy: { by: "agent", operatorQuote: { messageRef: "send-operator-word", at: at(4) } } });
  expect(view.revisedBy!.operatorQuote).not.toHaveProperty("conversationId");
  expect(view.revisedBy!.operatorQuote).not.toHaveProperty("text");
  expect(view.versions).toEqual([expect.objectContaining({ rule })]);

  // Agents now receive the amended wording, and the superseded one is gone.
  const profile = roleMemoryProfileForIdentity(emptyLaunchProfile({ cwd: sandbox }), role, recipient, true)!;
  const delivered = await learnedRulesForLaunchProfile(profile, { engine: "codex", conversationId: "conversation_next_seat", cwd: sandbox, home: sandbox }, () => {});
  expect(delivered).toContain(`- [${ref.id}] ${at(4).slice(0, 10).replaceAll("-", "")}* ${amended}`);
  expect(delivered!.split(`- [${ref.id}]`)).toHaveLength(2);

  // The operator can undo it from the learned-rules window.
  revertRule(written.version!, at(12));
  expect(activeRule(ref.id)).toMatchObject({ rule, revisedBy: { by: "operator", revertedTo: written.version } });
});

test("amending a reviewed form keeps its correction off the agenda until another correction arrives", async () => {
  chooseSource("active");
  const scope = projectScope(formProject);
  const seat = { project: formProject, conversationId: "fixture-seat" };
  const correction = leaveLessonForSeat(seat, { correction: true, lesson: {
    scope: "project", rule: "Compare the saved preferences before opening another review.", why,
  } }, at()).left[0]!;
  const round = form(315);
  answer(round, 0, words, 1);
  const pass = claimPass({ project: formProject, now: START + 2, repoDir: null })!;
  const ref = pass.decisionEvidence![0]!;
  applyCuration(pass, { scopes: [{ scope, revision: order(scope)[0]!.revision, order: [ref.id] }],
    adoptDecision: [{ evidence: ref.id, quote: words, to: scope, rule, why, note: why }],
    merge: [{ into: ref.id, from: [correction.id], rule, note: why }] }, at(3));
  patchPass(pass.id, { state: "succeeded", endedAt: at(4) });
  const operator = { project: formProject, conversationId: "fixture-operator" };
  const rewrite = { id: ref.id, rule: "Confirm the current preference before opening another review.", why };
  leaveLessonForOperator(operator, { rewrite }, at(5));
  expect(activeRule(ref.id)).toMatchObject({ operatorCorrection: true, rule: rewrite.rule });
  expect(curationStatus(formProject, START + 6).newLessons).toBe(0);
  const next = claimPass({ project: formProject, now: START + CURATION_INTERVAL_MS + 10, repoDir: null })!;
  const agenda = async () => (await readCuration(next)).scopes.find(s => s.scope === scope)?.corrections;
  expect(await agenda()).toBe(0);

  // A fresh correction of the same wording merges into the existing decision.
  const duplicate = leaveLessonForSeat(seat, { correction: true, lesson: { scope: "project", rule: rewrite.rule, why } }, at(CURATION_INTERVAL_MS + 20));
  expect(duplicate.left[0]?.mergedInto).toBe(ref.id);
  leaveLessonForOperator(operator, { rewrite: { ...rewrite, rule } }, at(CURATION_INTERVAL_MS + 30));
  expect(await agenda()).toBe(1);
});

test("the form project can amend inherited Legatus guidance while its source remains merged", () => {
  const ordinary = lesson();
  chooseSource("active");
  const round = form(314);
  answer(round, 0, words, 1);
  const pass = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  const ref = pass.decisionEvidence![0]!;
  const merged = "Check the form answer before choosing a review surface.";
  const adoptDecision = [{ evidence: ref.id, quote: words, to: LEGATUS_SCOPE, rule: merged, why, note: why }];
  applyCuration(pass, {
    scopes: [{ scope: ordinary.scope, revision: order(ordinary.scope)[0]!.revision, order: [] },
      ...order(LEGATUS_SCOPE, ordinary.id, ref.id)],
    move: [{ id: ordinary.id, to: LEGATUS_SCOPE, note: why }], adoptDecision,
  }, at(3));
  applyCuration(pass, { scopes: [{ scope: LEGATUS_SCOPE, revision: order(LEGATUS_SCOPE)[0]!.revision, order: [ordinary.id] }],
    merge: [{ into: ordinary.id, from: [ref.id], rule: merged, note: why }] }, at(4));
  const source = activeRule(ref.id);
  if (source.source.origin !== "decision") throw Error("expected a form decision");
  const foreignSource = { ...source.source, project: "other-form-project" };
  const foreign = Array.from({ length: 4096 }, (_, index) => ({
    ...source, id: `r_${index.toString(16).padStart(16, "0")}`, source: foreignSource,
  }));
  const survivor = activeRule(ordinary.id);
  const ids = [...foreign.map(item => item.id), ref.id];
  roleMemoryCollection()!.patchSync(() => ({ records: [...foreign,
    { ...survivor, acceptedDecisionIds: ids, mergedFrom: ids, decisionAncestrySize: ids.length }] }));
  const amendment = { rewrite: { id: ordinary.id, rule: "Confirm the saved preference before choosing a review surface.", why } };
  const operator = { project: formProject, conversationId: "fixture-operator" };
  const stage = { project: formProject, roleId: "builder", fixRound: false, pipelineId: "sample", stageId: "build", attempt: 1, conversationId: "fixture-stage" };
  recordLessonRequest({ ...stage, at: at(5) });
  const revision = roleMemoryCollection()!.revision();
  expect(() => leaveLessonForOperator({ ...operator, project: serviceProject }, amendment, at(5))).toThrow("active readable rule");
  expect(() => leaveLessonForSeat({ project: formProject, roleId: "legatus", conversationId: conversation }, amendment, at(5))).toThrow("only the operator can amend");
  expect(() => leaveLessons({ source: stage, request: stage, ...amendment, lessons: [], none: null, now: at(5) })).toThrow("active readable rule");
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  const amended = leaveLessonForOperator(operator, amendment, at(6)).left[0]!;
  expect(activeRule(ordinary.id)).toMatchObject({ rule: amendment.rewrite.rule, acceptedDecisionIds: ids, source: { origin: "seat" } });
  expect(activeRule(amended.version!)).toMatchObject({ versionOf: ordinary.id, rule: merged });
  expect(activeRule(ref.id)).toMatchObject({ rule: merged, state: "merged", mergedInto: ordinary.id });
  restoreRule(ref.id, at(7));
  expect(() => leaveLessonForOperator(operator, { rewrite: { ...amendment.rewrite, rule: merged } }, at(8))).toThrow("active readable rule");
});

test("a failed first curator pass retries from the original decision scan boundary", () => {
  lesson();
  const round = form(31);
  answer(round, 0, words, 1);
  const first = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  expect(first.decisionEvidence?.map(ref => "reviewId" in ref && ref.reviewId)).toEqual([round.id]);
  patchPass(first.id, { state: "failed", failure: "no-account", endedAt: at(3) });

  const retry = claimPass({ project: serviceProject, now: START + CURATION_INTERVAL_MS + 20, repoDir: null })!;
  expect(retry.decisionEvidence?.map(ref => "reviewId" in ref && ref.reviewId)).toEqual([round.id]);
});

test("a curator cannot split, rewrite or archive an adopted form decision", () => {
  startSeat();
  const round = form(310);
  answer(round, 0, words, 1);
  const pass = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  const ref = pass.decisionEvidence![0]!;
  applyCuration(pass, { scopes: order(LEGATUS_SCOPE, `decision:${ref.id}`), adoptDecision: [
    { evidence: ref.id, quote: words, to: LEGATUS_SCOPE, rule, why, note: why },
  ] }, at(3));
  const replacement = "Check the latest form answer before retaining an earlier preference.";
  const edits: CurationApply[] = [
    { scopes: order(LEGATUS_SCOPE, `split:${ref.id}:1`), split: [{ id: ref.id, note: why, parts: [{ to: LEGATUS_SCOPE, rule }, { to: LEGATUS_SCOPE, rule: replacement }] }] },
    { scopes: order(LEGATUS_SCOPE), rewrite: [{ id: ref.id, rule: replacement, note: why }] },
    { scopes: [...order(LEGATUS_SCOPE), ...order(projectScope(formProject), ref.id)], move: [{ id: ref.id, to: projectScope(formProject), note: why }] },
    ...(["task-specific", "budget", "stale"] as const).map(reason => ({
      scopes: order(LEGATUS_SCOPE), archive: [{ id: ref.id, reason, note: why }],
    })),
    { scopes: order(LEGATUS_SCOPE), problem: [{ id: ref.id, statement: replacement, evidence: why, note: why }] },
  ];
  const revision = roleMemoryCollection()!.revision();
  for (const edit of edits) {
    expect(() => applyCuration(pass, edit, at(4))).toThrow("keep the operator decision active");
    expect(roleMemoryCollection()!.revision()).toBe(revision);
  }
  expect(activeRule(ref.id)).toMatchObject({ rule, state: "active", source: { author: "typed", reviewId: round.id } });
});

test("a wording version leaves later evidence available in the same pass", () => {
  startSeat();
  const first = form(340), second = form(341), third = form(342);
  answer(first, 0, words, 1);
  answer(second, 0, words, 2);
  answer(third, 0, words, 3);
  const pass = claimPass({ project: serviceProject, now: START + 4, repoDir: null })!;
  const [newest, later, earlier] = pass.decisionEvidence!;
  const target = projectScope(formProject);
  const merged = "Check the recorded preference before choosing the review surface.";
  applyCuration(pass, { scopes: order(LEGATUS_SCOPE, newest!.id),
    adoptDecision: [{ evidence: newest!.id, quote: words, to: LEGATUS_SCOPE, rule: merged, why, note: why }] }, at(4));
  const versionHex = "abcd000000000042";
  const draws = [later!.id.slice(2), versionHex];
  const real = crypto.randomBytes.bind(crypto);
  const spy = spyOn(crypto, "randomBytes").mockImplementation(((size: number) =>
    size === 8 && draws.length ? Buffer.from(draws.shift()!, "hex") : real(size)) as typeof crypto.randomBytes);
  try {
    applyCuration(pass, { scopes: [{ scope: LEGATUS_SCOPE, revision: order(LEGATUS_SCOPE)[0]!.revision, order: [earlier!.id] }],
      adoptDecision: [{ evidence: earlier!.id, quote: words, to: LEGATUS_SCOPE, rule, why, note: why }],
      merge: [{ into: earlier!.id, from: [newest!.id], rule: merged, note: why }] }, at(5));
  } finally { spy.mockRestore(); }
  applyCuration(pass, { scopes: order(target, later!.id),
    adoptDecision: [{ evidence: later!.id, quote: words, to: target, rule, why, note: why }] }, at(6));
  expect(activeRule(later!.id)).toMatchObject({ rule, state: "active", source: { reviewId: second.id } });
  expect(activeRule(earlier!.id)).toMatchObject({ rule: merged, versions: [`r_${versionHex}`] });
  expect(activeRule(`r_${versionHex}`)).toMatchObject({ rule, versionOf: earlier!.id });
  expect(activeRule(newest!.id)).toMatchObject({ rule: merged, mergedInto: earlier!.id });
});

test.each(["same-call", "pass-undo", "version-restore"])("merge retains both authors through %s", async action => {
  const previous = action !== "same-call";
  startSeat();
  const first = form(311), second = form(312);
  answer(first, 0, words, 2);
  answer(second, 0, "Read the most recent answer before acting.", 1);
  const pass = claimPass({ project: serviceProject, now: START + 3, repoDir: null })!;
  const [joined, kept] = pass.decisionEvidence!;
  expect(kept).toMatchObject({ reviewId: second.id });
  expect(joined).toMatchObject({ reviewId: first.id });
  const merged = "Keep the existing review surface and check the latest answer before acting.";
  applyCuration(pass, { scopes: order(LEGATUS_SCOPE, `decision:${joined!.id}`), adoptDecision: [
    { evidence: joined!.id, quote: words, to: LEGATUS_SCOPE, rule: merged, why, note: why },
  ] }, at(4));
  const adopted = "Read the most recent operator answer before acting on a form.";
  const adoption = { evidence: kept!.id, quote: "most recent answer", to: LEGATUS_SCOPE, rule: adopted, why, note: why };
  let mergePass = pass;
  const mergeTime = previous ? CURATION_INTERVAL_MS + 8 : 5;
  if (previous) {
    applyCuration(pass, { scopes: order(LEGATUS_SCOPE, `decision:${kept!.id}`), adoptDecision: [adoption] }, at(5));
    patchPass(pass.id, { state: "succeeded", endedAt: at(6) });
    mergePass = claimPass({ project: serviceProject, now: START + mergeTime, repoDir: null })!;
  }
  const [{ revision }] = order(LEGATUS_SCOPE);
  const versionHex = "abcd000000000001";
  const draws = [kept!.id.slice(2), versionHex];
  const real = crypto.randomBytes.bind(crypto);
  const spy = previous ? undefined : spyOn(crypto, "randomBytes").mockImplementation(((size: number) =>
    size === 8 && draws.length ? Buffer.from(draws.shift()!, "hex") : real(size)) as typeof crypto.randomBytes);
  try {
    applyCuration(mergePass, {
      scopes: [{ scope: LEGATUS_SCOPE, revision, order: [previous ? kept!.id : `decision:${kept!.id}`] }],
      adoptDecision: previous ? [] : [adoption],
      merge: [{ into: kept!.id, from: [joined!.id], rule: merged, note: why }],
    }, at(mergeTime));
  } finally { spy?.mockRestore(); }
  const target = activeRule(kept!.id);
  expect(target).toMatchObject({ state: "active", rule: merged, mergedFrom: [joined!.id], acceptedDecisionIds: [joined!.id], wordingRevision: { by: "curator" } });
  expect(activeRule(joined!.id)).toMatchObject({ state: "merged", mergedInto: kept!.id });
  expect(activeRule(target.versions![0]!)).toMatchObject({ rule: adopted, source: { author: "typed" }, versionOf: target.id });
  expect(alwaysOn([target])).not.toContain(target.id);
  const view = projectView(serviceProject).scopes.find(item => item.scope === LEGATUS_SCOPE)!.active.find(item => item.id === target.id)!;
  expect(view.versions).toEqual([expect.objectContaining({ rule: adopted, decisionAuthor: "typed" })]);
  expect(view.revisedBy?.by).toBe("curator");
  expect(view).not.toHaveProperty("decisionAuthor");
  if (!previous) {
    expect(target.versions).toEqual([`r_${versionHex}`]);
    patchPass(mergePass.id, { state: "succeeded", endedAt: at(mergeTime + 1) });
    const child = Bun.spawn([process.execPath, "--eval", `
      import { revertCuratorPass } from ${JSON.stringify(path.join(import.meta.dir, "apply.ts"))};
      import { roleMemoryCollection } from ${JSON.stringify(path.join(import.meta.dir, "../roleStore.ts"))};
      const read = () => roleMemoryCollection().get(${JSON.stringify("r:" + target.id)});
      const before = read();
      const undo = revertCuratorPass(${JSON.stringify(mergePass.id)}, ${JSON.stringify(at(mergeTime + 2))});
      const after = read();
      const version = roleMemoryCollection().get("r:" + after.versions[0]);
      console.log(JSON.stringify({ before, after, version, skipped: undo.skipped }));
    `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    assertStateChildSuccess(exit, error);
    expect(JSON.parse(output)).toMatchObject({ before: { rule: merged, state: "active" },
      after: { rule: merged, state: "archived", reason: "undone" },
      version: { id: `r_${versionHex}`, versionOf: target.id, rule: adopted }, skipped: [] });
  }
  if (previous) {
    patchPass(mergePass.id, { state: "succeeded", endedAt: at(mergeTime + 1) });
    if (action === "version-restore") {
      setSystemTime(START + mergeTime + 2);
      const response = await changeRule(new NextRequest("http://localhost/api/role-memory", {
        method: "POST", headers: { host: "localhost", origin: "http://localhost", cookie: `llv_operator=${soloBrowserSession()}` },
        body: JSON.stringify({ project: serviceProject, ruleId: target.versions![0], action: "revert" }),
      }));
      expect(response.status).toBe(200);
      expect(activeRule(joined!.id)).toMatchObject({ state: "merged", mergedInto: target.id });
    } else {
      expect(revertCuratorPass(mergePass.id, at(mergeTime + 2)).skipped).toEqual([]);
    }
    const child = Bun.spawn([process.execPath, "--eval", `
      import { projectView, roleMemoryCollection } from ${JSON.stringify(path.join(import.meta.dir, "../roleStore.ts"))};
      import { alwaysOn } from ${JSON.stringify(path.join(import.meta.dir, "../roleSelect.ts"))};
      const stored = roleMemoryCollection().get(${JSON.stringify("r:" + target.id)});
      const scope = projectView(${JSON.stringify(serviceProject)}).scopes.find(s => s.scope === ${JSON.stringify(LEGATUS_SCOPE)});
      console.log(JSON.stringify({ kept: [...alwaysOn([stored])], view: scope.active.find(r => r.id === stored.id), audit: stored.revisedBy }));
    `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    assertStateChildSuccess(exit, error);
    expect(JSON.parse(output)).toMatchObject({ kept: [target.id], audit: { by: "operator", revertedTo: target.versions![0] },
      view: { rule: adopted, decisionAuthor: "typed", versions: [expect.objectContaining({ rule: merged, revisedBy: { by: "curator", at: at(mergeTime) } })] } });
  }
});

test.each([
  ["version", "none"], ["pass", "none"], ["version", "order"], ["pass", "order"],
  ["version", "order-and-edit"], ["pass", "order-and-edit"], ["version", "order-and-two-edits"],
] as const)("restart restores legacy wording attribution through %s undo (prior pass %s)", async (action, priorUndo) => {
  startSeat();
  chooseSource("active");
  const earlierEdits = priorUndo === "order-and-edit" ? 1 : priorUndo === "order-and-two-edits" ? 2 : 0;
  const count = 4 + Math.max(action === "pass" ? 1 : 0, earlierEdits);
  for (let i = 1; i <= count; i++) answer(form(350 + i), 0, words, i);
  const pass = claimPass({ project: serviceProject, now: START + 6, repoDir: null })!;
  // Oldest first: a merge takes the words of the newer decision it folds in.
  const ids = pass.decisionEvidence!.map(ref => ref.id).reverse();
  expect(ids).toHaveLength(count);
  const [edited, unchanged, firstSource, secondSource] = ids;
  const targets = [edited, unchanged];
  const merged = "Compare the saved preferences before choosing a review surface.";
  const discarded = "Review the sample totals before choosing the next step.";
  const lastEdit = "Compare the latest totals before selecting the next step.";
  const wording = (id: string) => id === firstSource ? merged : id === ids[4] ? priorUndo === "none" ? merged : discarded : id === ids[5] ? lastEdit : rule;
  applyCuration(pass, { scopes: order(LEGATUS_SCOPE, ...ids),
    adoptDecision: ids.map(evidence => ({ evidence, to: LEGATUS_SCOPE, rule: wording(evidence), why, note: why, quote: words })) }, at(6));
  applyCuration(pass, { scopes: [{ scope: LEGATUS_SCOPE, revision: order(LEGATUS_SCOPE)[0].revision, order: [...targets, ...ids.slice(4)] }],
    merge: [{ into: edited, from: [firstSource], rule: merged, note: why },
      { into: unchanged, from: [secondSource], rule, note: why }] }, at(7));
  if (action === "pass" && priorUndo === "none") {
    applyCuration(pass, { scopes: [{ scope: LEGATUS_SCOPE, revision: order(LEGATUS_SCOPE)[0].revision, order: targets }],
      merge: [{ into: edited, from: [ids[4]], rule: merged, note: why }] }, at(8));
  }
  patchPass(pass.id, { state: "succeeded", endedAt: at(9) });
  const store = roleMemoryCollection()!;
  const original = activeRule(edited).versions![0];
  let later = CURATION_INTERVAL_MS + 10;
  let discardedVersion: string | undefined;
  if (priorUndo !== "none") {
    const ordered = claimPass({ project: serviceProject, now: START + later, repoDir: null })!;
    applyCuration(ordered, { scopes: order(LEGATUS_SCOPE) }, at(later + 1));
    for (let edit = 0; edit < earlierEdits; edit++) {
      applyCuration(ordered, { scopes: [{ ...order(LEGATUS_SCOPE)[0], order: [...targets, ...ids.slice(5 + edit)] }],
        merge: [{ into: edited, from: [ids[4 + edit]], rule: edit === 0 ? discarded : lastEdit, note: why }] }, at(later + 2 + edit));
    }
    patchPass(ordered.id, { state: "succeeded", endedAt: at(later + 4) });
    expect(revertCuratorPass(ordered.id, at(later + 5)).skipped).toEqual([]);
    expect(activeRule(edited)).toMatchObject({ rule: merged, revisedBy: { by: "operator", at: at(later + 5) } });
    expect(activeRule(edited).revisedBy?.revertedTo).toBeUndefined();
    if (earlierEdits) {
      const chain = activeRule(edited).versions!;
      const expected = earlierEdits === 1 ? [rule, merged, discarded] : [rule, merged, discarded, lastEdit, discarded];
      expect(chain.map(id => activeRule(id).rule)).toEqual(expected);
      discardedVersion = chain[2];
      // Legacy merges omitted the stamp. A text restore inside the old undo
      // stamped its operator action until the earlier order call restored its fields.
      store.boundedPatch(chain.length - 1, tx => {
        for (const id of chain.slice(1)) {
          const snapshot = activeRule(id);
          tx.put({ ...snapshot, wordingRevision: snapshot.revisedBy?.revertedTo ? snapshot.revisedBy : undefined });
        }
      });
    }
    later += CURATION_INTERVAL_MS + 10;
  }
  // The older writer retained its version chain and receipts but omitted the wording stamp.
  store.boundedPatch(1, tx => tx.put({ ...activeRule(edited), wordingRevision: undefined }));
  let passId: string | undefined;
  const versions: string[] = [];
  if (action === "version") {
    for (const id of targets) {
      const amended = leaveLessonForOperator({ project: formProject, conversationId: "fixture-operator" }, {
        rewrite: { id, rule: "Read the latest sample before choosing a review surface.", why },
      }, at(later));
      versions.push(amended.left[0].version!);
    }
    expect(activeRule(versions[0]).wordingRevision).toEqual({ by: "curator", at: at(7) });
    store.boundedPatch(1, tx => tx.put({ ...activeRule(versions[0]), wordingRevision: undefined }));
    expect(await drainRoleHistory({ minEntries: 1, now: START + later, newestBackupAt: () => START + later })).toBeGreaterThan(0);
  } else {
    const next = claimPass({ project: serviceProject, now: START + later, repoDir: null })!;
    passId = next.id;
    if (priorUndo !== "none") {
      applyCuration(next, { scopes: [{ ...order(LEGATUS_SCOPE)[0], order: targets }],
        merge: [{ into: edited, from: [ids[4]], rule: wording(ids[4]), note: why }] }, at(later + 1));
    } else {
      applyCuration(next, { scopes: order(LEGATUS_SCOPE) }, at(later + 1));
    }
    patchPass(next.id, { state: "succeeded", endedAt: at(later + 2) });
    store.boundedPatch(2, tx => {
      const scope = tx.get(`s:${LEGATUS_SCOPE}`);
      if (scope?.kind !== "scope") throw Error("missing curator receipt");
      for (const entry of scope.history.filter(entry => entry.pass === next.id)) {
        for (const prior of entry.prior ?? []) delete prior.fields.wordingRevision;
      }
      tx.put(scope);
    });
  }
  const child = Bun.spawn([process.execPath, "--eval", `
    import { revertRule, roleMemoryCollection } from ${JSON.stringify(path.join(import.meta.dir, "../roleStore.ts"))};
    import { revertCuratorPass } from ${JSON.stringify(path.join(import.meta.dir, "apply.ts"))};
    import { alwaysOn } from ${JSON.stringify(path.join(import.meta.dir, "../roleSelect.ts"))};
    const now = ${JSON.stringify(at(later + 3))};
    const undo = ${JSON.stringify(passId ?? null)};
    const skipped = undo ? revertCuratorPass(undo, now).skipped : [];
    for (const version of ${JSON.stringify(versions)}) revertRule(version, now);
    const rows = ${JSON.stringify(targets)}.map(id => roleMemoryCollection().get("r:" + id));
    const discardedId = ${JSON.stringify(discardedVersion ?? null)};
    const discardedRow = discardedId && revertRule(discardedId, now);
    const restored = revertRule(${JSON.stringify(original)}, ${JSON.stringify(at(later + 4))});
    console.log(JSON.stringify({ skipped, rows, typed: [...alwaysOn(rows)], discarded: discardedRow?.rule, discardedTyped: discardedRow && [...alwaysOn([discardedRow])], original: restored.rule, originalTyped: [...alwaysOn([restored])] }));
  `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  expect(JSON.parse(output)).toMatchObject({ skipped: [], typed: [unchanged], original: rule, originalTyped: [edited],
    rows: [{ rule: merged, wordingRevision: { by: "curator", at: at(7) } }, { rule }],
    ...(discardedVersion ? { discarded, discardedTyped: [] } : {}) });
});

test("a legacy project rewrite moved to machine and undone keeps the typed decision's reserved place", async () => {
  startSeat();
  chooseSource("active");
  const scope = projectScope(formProject);
  for (const n of [1, 2, 3]) answer(form(370 + n), 0, words, n);
  const pass = claimPass({ project: formProject, now: START + 4, repoDir: null })!;
  const ids = pass.decisionEvidence!.map(ref => ref.id).reverse();
  expect(ids).toHaveLength(3);
  const [edited, genuine, mergeSource] = ids;
  const curated = "Record the sample count before sorting.";
  applyCuration(pass, { scopes: order(scope, ...ids),
    adoptDecision: ids.map(evidence => ({ evidence, to: scope, rule: evidence === mergeSource ? curated : rule, why, note: why, quote: words })) }, at(4));
  const adopted = activeRule(edited);
  applyCuration(pass, { scopes: [{ ...order(scope)[0], order: [edited, genuine] }],
    merge: [{ into: edited, from: [mergeSource], rule: curated, note: why }] }, at(7));
  patchPass(pass.id, { state: "succeeded", endedAt: at(8) });
  const beforeMove = { ...activeRule(edited), wordingRevision: undefined };
  const moved = "Compare the totals before sorting.";
  const forward = "r_fixture_forward", displaced = "r_fixture_displaced";
  // Main stored the forward snapshot in project and the undo snapshot in machine.
  // Undoing the preceding order call then replaced the live rule's revision pointer.
  const snapshot = { ...beforeMove, versions: undefined, state: "archived" as const, reason: "rewritten" as const, versionOf: edited };
  const change = { by: "curator" as const, added: [], merged: [], archived: [] };
  const undo = { ...change, pass: "fixture-move", revertedAt: at(10), undoSkipped: [] };
  const rewrite = { ...undo, at: at(9) };
  const store = roleMemoryCollection()!;
  store.boundedPatch(8, tx => {
    const project = tx.get(`s:${scope}`);
    if (project?.kind !== "scope") throw Error("missing fixture project");
    const rev = project.revision;
    tx.put({ ...snapshot, id: forward, changedAt: at(9) });
    tx.put({ ...snapshot, id: displaced, scope: "machine", movedFrom: scope, rule: moved,
      changedAt: at(10), revisedBy: { by: "curator", at: at(9) } });
    tx.put({ ...beforeMove, versions: [...beforeMove.versions!, forward, displaced],
      changedAt: at(10), revisedBy: { by: "operator", at: at(10) } });
    tx.put({ ...project, revision: rev + 4, history: [...project.history,
      { ...undo, revision: rev + 1, at: at(8) },
      { ...rewrite, revision: rev + 2, moved: [{ id: edited, from: scope, to: "machine" }], rewritten: [{ id: edited, version: forward }] }] });
    tx.put({ kind: "scope", scope: "machine", revision: 2, active: [], history: [{ ...rewrite, revision: 1, rewritten: [] }] });
  });
  expect(await drainRoleHistory({ minEntries: 1, now: START + 11, newestBackupAt: () => START + 11 })).toBeGreaterThan(0);
  const child = Bun.spawn([process.execPath, "--eval", `
    import { leaveLessonForOperator } from ${JSON.stringify(path.join(import.meta.dir, "../roleStage.ts"))};
    import { revertRule } from ${JSON.stringify(path.join(import.meta.dir, "../roleStore.ts"))};
    const amended = leaveLessonForOperator({ project: ${JSON.stringify(formProject)}, conversationId: "fixture-operator" },
      { rewrite: { id: ${JSON.stringify(edited)}, rule: "Record the totals after sorting.", why: ${JSON.stringify(why)} } }, ${JSON.stringify(at(12))});
    console.log(JSON.stringify(revertRule(amended.left[0].version, ${JSON.stringify(at(13))})));
  `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [out, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  const restored: RoleMemoryRule = JSON.parse(out);
  expect(restored).toMatchObject({ scope, rule: curated, wordingRevision: { by: "curator", at: at(7) } });
  const typed = activeRule(genuine);
  const kept = Array.from({ length: 10 }, (_, i) => ({ ...typed, id: `r_${i.toString(16).padStart(16, "0")}`,
    rule: `${"Count every sample. ".repeat(13).slice(12)}Set ${i + 1}.`, keptByOperatorAt: at() }));
  // With its date each line takes 288 of the reserved 3000 characters, so one more rule fits.
  expect([...kept.map(ruleLine).join("\n")]).toHaveLength(2880);
  const reserved = kept.map(row => row.id);
  expect([...alwaysOn([...kept, adopted, typed])]).toEqual([...reserved, edited]);
  expect([...alwaysOn([...kept, restored, typed])]).toEqual([...reserved, genuine]);
});

test("individual restore after restart reserves only the split child that inherited typed wording", async () => {
  startSeat();
  chooseSource("active");
  const scope = projectScope(formProject);
  const inherited = "Count the samples before sorting them.";
  for (let n = 1; n <= 4; n++) answer(form(380 + n), 0, words, n);
  const pass = claimPass({ project: formProject, now: START + 5, repoDir: null })!;
  const ids = pass.decisionEvidence!.map(ref => ref.id).reverse();
  expect(ids).toHaveLength(4);
  const [edited, typed, firstSource, secondSource] = ids;
  applyCuration(pass, { scopes: order(scope, ...ids), adoptDecision: ids.map(evidence => ({
    evidence, quote: words, rule: evidence === edited ? rule : inherited, why, to: scope, note: why,
  })) }, at(5));
  applyCuration(pass, { scopes: [{ ...order(scope)[0], order: [edited, typed] }], merge: [
    { into: edited, from: [firstSource], rule: inherited, note: why },
    { into: typed, from: [secondSource], rule: inherited, note: why },
  ] }, at(6));
  patchPass(pass.id, { state: "succeeded", endedAt: at(7) });

  // The legacy writer allowed a form decision to split. It saved the displaced
  // parent text and gave the unchanged second part an empty version chain.
  const children = ["r_abcd000000000081", "r_abcd000000000082"];
  const store = roleMemoryCollection()!;
  store.boundedPatch(16, tx => {
    const held = tx.get(`s:${scope}`);
    if (held?.kind !== "scope") throw Error("missing split scope");
    const splitAt = at(8);
    const parents = [edited, typed].map(id => ({ ...activeRule(id), wordingRevision: undefined }));
    const prior = parents.map((parent, i) => {
      const version = `r_abcd00000000009${i}`;
      const { rule, why, hints, ...fields } = parent;
      tx.put({ ...fields, rule, why, hints, id: version, state: "archived", reason: "rewritten",
        versionOf: parent.id, versions: undefined, changedAt: splitAt });
      tx.put({ ...parent, rule: "Compare the counts after sorting.", versions: [...parent.versions ?? [], version],
        splitChildren: [children[i]], revisedBy: { by: "curator", at: splitAt }, changedAt: splitAt, curatedAt: splitAt });
      tx.put({ ...parent, id: children[i], versions: [], splitFrom: parent.id, splitAt,
        createdAt: splitAt, changedAt: splitAt, curatedAt: splitAt });
      return { id: parent.id, version, fields };
    });
    const revision = held.revision + 1;
    tx.put({ ...held, active: [...held.active, ...children], revision, history: [...held.history, {
      by: "curator", pass: "fixture-split", at: splitAt, revision, before: held.active, prior,
      created: children, added: [], merged: [], archived: [], rewritten: prior.map(({ id, version }) => ({ id, version })),
      split: parents.map((parent, i) => ({ id: parent.id, parts: [parent.id, children[i]] })),
    }] });
  });
  const versions = children.map(id => leaveLessonForOperator({ project: formProject, conversationId: "fixture-operator" },
    { rewrite: { id, rule: "Compare the measurements before sorting.", why } }, at(9)).left[0].version!);
  const curator = { by: "curator" as const, at: at(6) };
  expect(versions.map(id => activeRule(id).wordingRevision)).toEqual([curator, undefined]);
  // Also exercise restore of a first snapshot saved before recovery was available.
  store.boundedPatch(1, tx => tx.put({ ...activeRule(versions[0]), wordingRevision: undefined }));
  const child = Bun.spawn([process.execPath, "--eval", `
    import { revertRule } from ${JSON.stringify(path.join(import.meta.dir, "../roleStore.ts"))};
    const rows = ${JSON.stringify(versions)}.map(id => revertRule(id, ${JSON.stringify(at(10))}));
    console.log(JSON.stringify(rows));
  `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [out, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  const restored: RoleMemoryRule[] = JSON.parse(out);
  expect(restored.map(row => [row.rule, row.why, row.wordingRevision])).toEqual([
    [inherited, why, curator], [inherited, why, undefined],
  ]);
  const kept = Array.from({ length: 10 }, (_, i) => ({ ...restored[1], id: `r_${i.toString(16).padStart(16, "0")}`,
    rule: `${"Count every sample. ".repeat(13).slice(12)}Set ${i + 1}.`, keptByOperatorAt: at() }));
  // With its date each line takes 288 of the reserved 3000 characters, so one more rule fits.
  expect([...kept.map(ruleLine).join("\n")]).toHaveLength(2880);
  expect([...alwaysOn([...kept, ...restored])]).toEqual([...kept.map(row => row.id), children[1]]);
});

test.each([false, true])("a full protected scope admits a verified form decision with recovery %s", recover => {
  const own = lesson();
  const seed = activeRule(own.id);
  const scope = projectScope(formProject);
  const kept = "r_fixture_kept", archived = "r_fixture_archived", ordinary = "r_fixture_ordinary";
  roleMemoryCollection(true)!.boundedPatch(4, tx => {
    tx.put({ ...seed, id: kept, scope, keptByOperatorAt: at(), rule: "Count every sample. ".repeat(Math.ceil(ROLE_MEMORY_BOUND / 20)) });
    tx.put({ ...seed, id: ordinary, scope });
    if (recover) tx.put({ ...seed, id: archived, scope, state: "archived", reason: "budget",
      source: { origin: "decision", author: "typed", reviewId: "fixture-earlier-review", project: formProject, roleId: null, fixRound: false } });
    tx.put({ kind: "scope", scope, revision: 1, active: [kept, ordinary], history: [] });
  });
  const round = form(313);
  answer(round, 0, words, 1);
  const pass = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  const ref = pass.decisionEvidence![0]!;
  const adoptDecision = [{ evidence: ref.id, quote: words, to: scope, rule, why, note: why }];
  const edits: CurationApply = { scopes: [{ scope, revision: 1, order: [kept, ref.id] }], adoptDecision,
    archive: [{ id: ordinary, reason: "budget", note: why }],
    ...(recover ? { restore: [archived], merge: [{ into: ref.id, from: [archived], rule, note: why }] } : {}) };
  // An ordinary new split part still has to fit in the final order.
  const before = roleMemoryCollection()!.revision();
  expect(() => applyCuration(pass, { ...edits, archive: [], merge: [],
    scopes: [{ scope, revision: 1, order: [kept, ref.id, ordinary, `split:${ordinary}:1`, ...(recover ? [archived] : [])] }],
    split: [{ id: ordinary, parts: [{ to: scope, rule }, { to: scope, rule: "Count all samples before grouping the observations." }], note: why }],
  }, at(3))).toThrow("character bound");
  expect(roleMemoryCollection()!.revision()).toBe(before);
  applyCuration(pass, edits, at(4));
  expect(activeRule(ref.id)).toMatchObject({ state: "active", source: { reviewId: round.id } });
  expect(activeRule(kept).state).toBe("active");
  if (recover) {
    expect(activeRule(archived)).toMatchObject({ state: "merged", mergedInto: ref.id });
    expect(activeRule(ref.id).acceptedDecisionIds).toContain(archived);
  }
});

test("a successful 50-item curator batch leaves overflow eligible and deduplicates adopted evidence", () => {
  startSeat();
  const rounds = Array.from({ length: 52 }, (_, i) => form(100 + i));
  rounds.forEach((round, i) => answer(round, 0, `typed choice ${i}`, i + 1));
  const first = claimPass({ project: serviceProject, now: START + 60, repoDir: null })!;
  expect(first.decisionEvidence).toHaveLength(50);
  expect(first.decisionEvidenceHasMore).toBe(true);
  const refs = first.decisionEvidence!;
  applyCuration(first, {
    scopes: order(LEGATUS_SCOPE, ...refs.map(ref => `decision:${ref.id}`)),
    adoptDecision: refs.map((ref, i) => ({ evidence: ref.id, to: LEGATUS_SCOPE,
      rule: `Apply operator choice ${i} to the existing review surface before proceeding.`, why, note: why })),
  }, at(61));
  patchPass(first.id, { state: "succeeded", endedAt: at(62) });

  const next = claimPass({ project: serviceProject, now: START + CURATION_INTERVAL_MS + 100, repoDir: null })!;
  expect(next.decisionEvidence).toHaveLength(2);
  expect(next.decisionEvidence?.[0]).toMatchObject({ reviewId: rounds[1]!.id });
  expect(next.decisionEvidence?.[1]).toMatchObject({ reviewId: rounds[0]!.id });
  expect(next.decisionEvidenceHasMore).toBe(false);
});

test("successful discarded batches advance through reviewed forms without starving overflow", async () => {
  startSeat();
  const rounds = Array.from({ length: 51 }, (_, i) => form(200 + i));
  rounds.forEach((round, i) => answer(round, 0, `typed discarded choice ${i}`, i + 1));
  const first = claimPass({ project: serviceProject, now: START + 60, repoDir: null })!;
  expect(first.decisionEvidence).toHaveLength(50);
  const page = await readCuration(first, "decisions");
  expect(page.decisions).toHaveLength(50);
  expect(page.cursor).toBeNull();
  patchPass(first.id, { state: "succeeded", endedAt: at(61) });
  const next = claimPass({ project: serviceProject, now: START + CURATION_INTERVAL_MS + 100, repoDir: null })!;
  expect(next.decisionEvidence).toHaveLength(1);
  expect(next.decisionEvidence?.[0]).toMatchObject({ reviewId: rounds[0]!.id });
  expect(next.decisionEvidenceHasMore).toBe(false);
});

const MINUTE = 60_000;
/** Two rule scopes, of which a pass reads one and leaves the other. */
function twoScopes() {
  const seed = activeRule(lesson().id);
  roleMemoryCollection(true)!.boundedPatch(4, tx => [roleScope(formProject, "builder"), projectScope(formProject)].forEach((scope, i) => {
    tx.put({ ...seed, id: `r_fixture_${i}`, scope });
    tx.put({ kind: "scope", scope, revision: 1, active: [`r_fixture_${i}`], history: [] });
  }));
}
async function partialPass(now: number, failure: string | null = null) {
  const claimed = claimPass({ project: formProject, now, repoDir: null })!;
  const pass = patchPass(claimed.id, { state: "running", conversationId: `conversation_${claimed.id}` })!;
  const { reviewScopes } = await readCuration(pass);
  expect(reviewScopes).toHaveLength(2);
  let page = await readCuration(pass, "decisions");
  while (page.cursor) page = await readCuration(pass, "decisions", page.cursor);
  return { pass, reviewScopes, end: () => {
    settle(pass, { sources: { ...defaultSeatTickSources(), now: () => now + MINUTE }, archive: () => {} }, failure);
    return readPass(pass.id)!;
  } };
}

test.each([["itself", null, 0], ["the time limit", "timed-out", 3], ["a dead host", "host-died", 3]] as const)("after a partial pass ended by %s, %s, the next one is offered %i of the decisions it read", async (_end, failure, offered) => {
  twoScopes();
  [1, 2, 3].forEach(number => answer(form(number), 0, `typed choice ${number}`, number));
  const first = await partialPass(START + 10, failure);
  await readCuration(first.pass, first.reviewScopes[0]!);
  expect(first.pass.decisionEvidence).toHaveLength(3);
  expect(first.end()).toMatchObject({ state: "partial", outcome: "partial" });
  const next = claimPass({ project: formProject, now: START + 17 * MINUTE, repoDir: null })!;
  expect(next.decisionEvidence).toEqual(first.pass.decisionEvidence!.slice(0, offered));
});

test("repeated partial passes reach the decisions behind a full batch", async () => {
  twoScopes();
  const rounds = Array.from({ length: 52 }, (_, i) => form(500 + i));
  rounds.forEach((round, i) => answer(round, 0, `typed choice ${i}`, i + 1));
  const first = await partialPass(START + 60);
  expect(first.pass).toMatchObject({ decisionEvidenceHasMore: true });
  expect(first.end().state).toBe("partial");
  const second = await partialPass(START + 17 * MINUTE);
  expect(second.pass.decisionEvidence?.map(ref => "reviewId" in ref && ref.reviewId)).toEqual([rounds[1]!.id, rounds[0]!.id]);
  expect(second.end().state).toBe("partial");
  const third = claimPass({ project: formProject, now: START + 48 * MINUTE, repoDir: null })!;
  expect(third.decisionEvidence).toEqual([]);
});

test("a turn cut short after its last commit still owes a decision it only read", async () => {
  twoScopes();
  [1, 2].forEach(number => answer(form(number), 0, `typed choice ${number}`, number));
  const { pass, reviewScopes, end } = await partialPass(START + 10, "host-died");
  const [adopted, open] = pass.decisionEvidence!;
  const target = projectScope(formProject);
  for (const scope of reviewScopes) applyCuration(pass, { scopes: order(scope, ...(scope === target ? [`decision:${adopted!.id}`] : [])),
    ...(scope === target ? { adoptDecision: [{ evidence: adopted!.id, to: scope, rule, why, note: why }] } : {}) }, at(20));
  const held = end();
  expect(held).toMatchObject({ state: "partial", failure: "host-died", partialReason: "interrupted" });
  expect(held.unfinished).toBeUndefined();
  const next = claimPass({ project: formProject, now: START + 17 * MINUTE, repoDir: null })!;
  expect(next.decisionEvidence).toEqual([open!]);
});

test("a clean pass that skips decisions leaves them eligible", async () => {
  startSeat();
  const round = form(313);
  answer(round, 0, words, 1);
  const first = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  expect(first.decisionEvidence).toEqual([expect.objectContaining({ reviewId: round.id })]);
  expect((await readCuration(first)).decisions?.count).toBe(1);
  patchPass(first.id, { state: "succeeded", endedAt: at(3) });
  const next = claimPass({ project: serviceProject, now: START + CURATION_INTERVAL_MS + 4, repoDir: null })!;
  expect(next.decisionEvidence).toEqual(first.decisionEvidence!);
});

test("settlement retires exactly the decision evidence returned on the first page", async () => {
  startSeat();
  const rounds = Array.from({ length: 40 }, (_, i) => form(400 + i));
  rounds.forEach((round, i) => answer(round, 0, `Recorded choice ${i}: ${"retain the existing review surface. ".repeat(24)}`, i + 1));
  const first = claimPass({ project: serviceProject, now: START + 60, repoDir: null })!;
  const page = await readCuration(first, "decisions");
  expect(page.decisions.length).toBeGreaterThan(0);
  expect(page.cursor).toBeTruthy();
  const unread = first.decisionEvidence!.slice(page.decisions.length);
  expect(unread.length).toBeGreaterThan(0);
  expect((await readCuration(first, "decisions")).decisions).toEqual(page.decisions);
  patchPass(first.id, { state: "succeeded", endedAt: at(61) });
  const next = claimPass({ project: serviceProject, now: START + CURATION_INTERVAL_MS + 100, repoDir: null })!;
  expect(next.decisionEvidence).toEqual(unread);
});

test("a later answer to an adopted form appears once with a distinct evidence ID", async () => {
  startSeat();
  const round = form(314);
  answer(round, 0, words, 1);
  const first = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  const original = first.decisionEvidence![0]!;
  applyCuration(first, { scopes: order(LEGATUS_SCOPE, `decision:${original.id}`), adoptDecision: [
    { evidence: original.id, quote: words, to: LEGATUS_SCOPE, rule, why, note: why },
  ] }, at(3));
  patchPass(first.id, { state: "succeeded", endedAt: at(4) });
  const amended = "Use the separate review surface for this form.";
  setSystemTime(START + 5);
  expect(decidePrototype(new NextRequest("http://localhost/api/projects/decisions", { headers: { cookie: `llv_operator=${soloBrowserSession()}` } }), null,
    { reviewId: round.id, chosen: [], answers: [{ questionId: "place", options: [1] }], comment: amended },
    { ...prototypeWorld, orchestrator: () => null })).toBe(true);
  expect(findSeatRound(round.id)?.decision?.revision).toBe(2);
  const next = claimPass({ project: serviceProject, now: START + CURATION_INTERVAL_MS + 10, repoDir: null })!;
  expect(next.decisionEvidence).toEqual([expect.objectContaining({ reviewId: round.id })]);
  expect(next.decisionEvidence![0]!.id).not.toBe(original.id);
  expect((await readCuration(next, "decisions")).decisions[0]?.text).toEqual([amended]);
  expect(activeRule(original.id)).toMatchObject({ rule, source: { reviewId: round.id } });
  patchPass(next.id, { state: "succeeded", endedAt: at(CURATION_INTERVAL_MS + 11) });
  const later = claimPass({ project: serviceProject, now: START + 2 * CURATION_INTERVAL_MS + 20, repoDir: null })!;
  expect(later.decisionEvidence).toEqual([]);
});

test("retained decision rules do not multiply the cost of selecting 50 forms", () => {
  const round = form(315);
  answer(round, 0, words, 1);
  const saved = findSeatRound(round.id)!;
  const baseRule = activeRule(lesson().id);
  const db = new Database(path.join(sandbox, "state.sqlite"));
  try {
    const insert = db.query(`INSERT INTO state_rows
      (collection,row_key,value_json,row_order,row_revision,controller_active) VALUES (?,?,?,?,1,0)`);
    const seed = db.transaction((from: number, until: number) => {
      for (let i = from; i < until; i++) {
        const reviewId = `pr_${(1000 + i).toString(16).padStart(32, "0")}`;
        const ruleId = `r_${(2000 + i).toString(16).padStart(16, "0")}`;
        insert.run("seat-decisions", `r:${reviewId}`, JSON.stringify({ ...saved, id: reviewId }), i);
        insert.run("role_memory", `r:${ruleId}`, JSON.stringify({ ...baseRule, id: ruleId, state: "archived",
          source: { origin: "decision", author: "typed", project: formProject, reviewId: `retained-${i}` } }), i);
      }
    });
    seed(0, 99);
    const measure = () => Array.from({ length: 3 }, () => {
      const start = performance.now();
      const selection = selectDecisionEvidence(at(), at(2));
      const elapsed = performance.now() - start;
      expect(selection.refs).toHaveLength(50);
      expect(selection.hasMore).toBe(true);
      return elapsed;
    }).sort((a, b) => a - b);
    const small = measure();
    seed(99, 999);
    const large = measure();
    console.info(`Decision evidence at 100 and 1,000 rows per collection (ms): ${small.map(n => n.toFixed(1)).join(", ")} / ${large.map(n => n.toFixed(1)).join(", ")}`);
    expect(large[1]!).toBeLessThan(350);
  } finally { db.close(); }
});

test("a saved task answer uses the current task project and the operator's custom text", () => {
  // The task store captures its default path when the module loads.
  process.env.LLV_STATE_DIR = path.dirname(TASKS_FILE);
  lesson();
  const taskId = "task-form";
  const taskProject = "project-forms";
  const original = form(1);
  const round = { ...original, id: `pr_${"2".repeat(32)}`, taskId, questions: original.questions!.map(q => ({ ...q, other: true })) };
  saveTasks([{ id: taskId, project: taskProject, status: "inbox", placement: "unplaced", text: "Review existing layout",
    assignments: [], createdAt: at(), updatedAt: at(), prototypeReviews: [round] }]);
  setSystemTime(START + 1);
  expect(decidePrototype({ kind: "operator-in-process", authorize() {} }, taskId, {
    reviewId: round.id, chosen: [], comment: "", originalReply: "Use my custom answer.",
    answers: [{ questionId: "place", options: [], other: true, customText: words }],
  }, { ...prototypeWorld, orchestrator: () => null })).toBe(true);
  expect(loadPrototypeTask(taskId)?.prototypeReviews?.[0]?.decision?.answers?.[0]?.customText).toBe(words);
  const pass = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  const ref = pass.decisionEvidence![0]!;
  expect(ref).toMatchObject({ reviewId: round.id, taskId, project: taskProject });
  expect(decisionRuleSource(ref, words)).toMatchObject({ reviewId: round.id, project: taskProject, author: "typed" });
});

test("a round amended by Legatus after the pass was claimed is refused at apply", () => {
  lesson();
  const round = form(1);
  answer(round, 0, words, 1);
  const pass = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  const ref = pass.decisionEvidence![0]!;
  mutateSeatRound(round.id, stored => { stored.decision!.decidedBy = { kind: "legatus", conversationId: conversation }; });
  expect(() => applyCuration(pass, { scopes: order(LEGATUS_SCOPE, `decision:${ref.id}`),
    adoptDecision: [{ evidence: ref.id, quote: words, to: LEGATUS_SCOPE, rule, why, note: why }] }, at(3)))
    .toThrow("operator evidence changed");
  expect(roleMemoryCollection()?.get(`r:${ref.id}`)).toBeNull();
});

test("the pass reads delivered operator messages to Legatus with channel and a hard limit", () => {
  startSeat();
  const registry = agentRegistry();
  const target = registry.ensureConversation("codex", path.join(sandbox, "legatus.jsonl"), "fixture-account");
  const intent = { project: serviceProject, clientRequestId: "rotate-fixture", conversationId: target.id };
  beginOrchestratorSeatIntent({ ...intent, mandate: "Review the saved operator choices.", mode: "existing", now: at(2) });
  completeOrchestratorSeatIntent({ ...intent, path: null, now: at(3) });
  const send = (key: string, text: string, origin: NonNullable<Parameters<typeof registry.holdDelivery>[6]>["origin"], atMs: number, delivered = true) => {
    setSystemTime(START + atMs);
    const delivery = registry.holdDelivery(target.id, text, key, "text", [], null, { operationId: `send-${key}`, origin });
    if (delivered) registry.recordDeliveryOutcome(delivery.id, "delivered");
  };
  send("typed", words, { kind: "operator" }, 5);
  send("voice", "Keep the headings short.", { kind: "operator", channel: "voice-delegatus" }, 6);
  send("agent", words, { kind: "agent", role: "builder" }, 7);
  send("pending", words, { kind: "operator" }, 8, false);
  send("prototype-decision:generated", words, { kind: "operator" }, 9);

  for (let i = 0; i < 52; i++) answer(form(i + 1), 0, "", 10 + i);
  const pass = claimPass({ project, now: START + 70, repoDir: null })!;
  const refs = pass.decisionEvidence!;
  expect(refs).toHaveLength(50);
  expect(refs.slice(0, 2)).toEqual([expect.objectContaining({ messageRef: "send-typed" }), expect.objectContaining({ messageRef: "send-voice" })]);
  expect(refs[2]).toMatchObject({ reviewId: `pr_${(52).toString(16).padStart(32, "0")}` });
  expect(decisionRuleSource(refs[0]!, "existing review")).toMatchObject({ author: "typed", origin: "decision" });
  expect(decisionRuleSource(refs[0]!, "Existing review")).toMatchObject({ author: "clicked" });
  expect(decisionRuleSource(refs[1]!, "headings short")).toMatchObject({ author: "voice" });
});

test("Legatus lessons use their own scope and a decision cites one delivered or opened active rule", async () => {
  const own = lesson();
  const saved = activeRule(own.id);
  expect(saved.scope).toBe(roleScope(serviceProject, "legatus"));
  expect(saved.source).toMatchObject({ origin: "seat", project: serviceProject, roleId: "legatus", conversationId: conversation });
  expect(saved.source).not.toHaveProperty("author");

  const round = form(1);
  answer(round, 0, words, 1);
  const pass = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  const ref = pass.decisionEvidence![0]!;
  applyCuration(pass, { scopes: order(LEGATUS_SCOPE, `decision:${ref.id}`), adoptDecision: [
    { evidence: ref.id, quote: words, to: LEGATUS_SCOPE, rule, why, note: why },
  ] }, at(3));

  expect(() => legatusDecisionRule(formProject, conversation, [ref.id])).toThrow("cite one active rule");
  expect(() => legatusDecisionRule(formProject, conversation, own.id)).toThrow("active rule readable");
  expect(() => legatusDecisionRule(formProject, conversation, ref.id)).toThrow("received or opened");
  const search = (p: string) => searchMemory(new Request(`http://localhost/api/search/memory?q=surface&reader=legatus&project=${p}`));
  const matches = async (p: string) => (await (await search(p)).json()).items.map((item: { id: string }) => item.id);
  expect(await matches(formProject)).toEqual([ref.id]);
  expect(await matches(serviceProject)).toEqual(expect.arrayContaining([ref.id, own.id]));

  const open = (caller?: string, reader = "legatus") => openMemory(memoryOpenRequest(
    { id: ref.id, requestId: "open-decision", project: formProject, reader, conversationId: conversation },
    caller ? { [VIEWER_SPAWN_CAPABILITY_HEADER]: "k".repeat(43) } : {},
  ));
  setCallerConversationResolverForTests(() => "conversation_other");
  const foreignCaller = await open("other");
  expect(foreignCaller.status).toBe(403);
  expect(await foreignCaller.json()).toEqual({ error: "the Legatus conversation must open the rule itself" });
  expect((await open(undefined, "ordinary")).status).toBe(200);
  expect(() => legatusDecisionRule(formProject, conversation, ref.id)).toThrow("received or opened");
  setCallerConversationResolverForTests(() => conversation);
  expect((await open("legatus")).status).toBe(200);

  const nextForm = form(2);
  const context = { kind: "legatus" as const, conversationId: conversation, ruleId: ref.id, authorize() {} };
  const world = { ...prototypeWorld, orchestrator: () => null };
  const choice = { reviewId: nextForm.id, chosen: [], skip: true as const, comment: "" };
  startSeat();
  expect(() => decidePrototype(context, null, choice, world)).toThrow("enabled setting and the current Legatus seat");
  expect(updateOperatorSettings({ legatus: { enabled: true, changedBy: { kind: "operator" } } }, at(3))?.legatus?.enabled).toBe(true);
  expect(() => decidePrototype({ ...context, conversationId: "conversation_other" }, null, choice, world))
    .toThrow("enabled setting and the current Legatus seat");
  expect(findSeatRound(nextForm.id)?.decision).toBeUndefined();
  expect(decidePrototype(context, null, choice, world)).toBe(true);
  expect(findSeatRound(nextForm.id)?.decision?.decidedBy).toEqual({ kind: "legatus", conversationId: conversation, ruleId: ref.id,
    ruleHash: crypto.createHash("sha256").update(rule).digest("hex") });

  const profile = roleMemoryProfileForIdentity(emptyLaunchProfile({ cwd: sandbox }), "legatus", serviceProject, true)!;
  let receipt: MemoryDeliveryReceipt | undefined;
  const output = await learnedRulesForLaunchProfile(profile, { engine: "codex", conversationId: "conversation_rotated", cwd: sandbox, home: sandbox }, value => { receipt = value; });
  expect(output).toContain(`[${own.id}]`);
  expect(output).toContain(`[${ref.id}]`);
  await confirmMemoryDelivery(receipt);
  expect(legatusDecisionRule(formProject, "conversation_rotated", ref.id)?.ruleId).toBe(ref.id);
  deleteRule(ref.id, at(4));
  expect(() => legatusDecisionRule(formProject, conversation, ref.id)).toThrow("active rule readable");
});

test("a partial Legatus rule open cannot authorize a citation, while a complete open can", async () => {
  lesson();
  const round = form(40);
  answer(round, 0, words, 1);
  const pass = claimPass({ project: serviceProject, now: START + 2, repoDir: null })!;
  const ref = pass.decisionEvidence![0]!;
  const longRule = "Keep the existing review surface when it presents the complete operator choice. ".repeat(3).trim();
  applyCuration(pass, { scopes: order(LEGATUS_SCOPE, `decision:${ref.id}`), adoptDecision: [
    { evidence: ref.id, quote: "existing review surface", to: LEGATUS_SCOPE, rule: longRule, why, note: why },
  ] }, at(3));

  setCallerConversationResolverForTests(() => conversation);
  const open = (requestId: string, maxBytes: number) => openMemory(memoryOpenRequest(
    { id: ref.id, requestId, project: formProject, reader: "legatus", conversationId: conversation, maxBytes },
    { [VIEWER_SPAWN_CAPABILITY_HEADER]: "k".repeat(43) },
  ));
  const partial = await (await open("partial", 320)).json() as { item: { body: string; summary: string } };
  expect(partial.item.body.length).toBeLessThan(longRule.length);
  expect(() => legatusDecisionRule(formProject, conversation, ref.id)).toThrow("received or opened");

  const complete = await (await open("complete", 16_000)).json() as { item: { body: string } };
  expect(complete.item.body).toBe(longRule);
  expect(legatusDecisionRule(formProject, conversation, ref.id)?.ruleId).toBe(ref.id);
});

describe("Legatus citation history", () => {
  let restoreIds: () => void;
  beforeEach(() => {
    let next = 0;
    const real = crypto.randomBytes.bind(crypto);
    const draws = spyOn(crypto, "randomBytes").mockImplementation(((size: number) =>
      size === 8 ? Buffer.from(`abcd0000${(++next).toString(16).padStart(8, "0")}`, "hex") : real(size)) as typeof crypto.randomBytes);
    restoreIds = () => draws.mockRestore();
  });
  afterEach(() => restoreIds());

  test("confirmed delivery of an earlier wording survives a curator rewrite under the same id", async () => {
    const prior = lesson();
    const profile = roleMemoryProfileForIdentity(emptyLaunchProfile({ cwd: sandbox }), "legatus", serviceProject, true)!;
    let receipt: MemoryDeliveryReceipt | undefined;
    const output = await learnedRulesForLaunchProfile(profile,
      { engine: "codex", conversationId: conversation, cwd: sandbox, home: sandbox }, value => { receipt = value; });
    expect(output).toContain(`[${prior.id}]`);
    const pass = claimPass({ project: serviceProject, now: START + 1, repoDir: null })!;
    applyCuration(pass, { scopes: order(prior.scope), rewrite: [
      { id: prior.id, rule: "Read the current review before preparing another choice.", note: why },
    ] }, at(2));
    expect(activeRule(prior.id).rule).not.toBe(rule);
    expect(() => legatusDecisionRule(serviceProject, conversation, prior.id)).toThrow("Open the active rule");
    await confirmMemoryDelivery(receipt);
    expect(legatusDecisionRule(serviceProject, conversation, prior.id)?.ruleId).toBe(prior.id);
    deleteRule(prior.id, at(3));
    expect(() => legatusDecisionRule(serviceProject, conversation, prior.id)).toThrow("without a ruleId");
  });

  test("each opened predecessor authorizes the active successor and an old citation records the survivor", async () => {
    const scope = projectScope(formProject);
    const seat = { project: formProject, roleId: "legatus" as const, conversationId: conversation };
    const write = (rule: string) => leaveLessonForSeat(seat, { lesson: { scope: "project", rule, why } }, at()).left[0]!.id;
    const first = write(rule);
    const second = write("Review all proposed choices before recording the decision.");
    const middle = write("Compare the current choices with the previous review.");
    const last = write("Record the chosen option alongside the review.");
    const unrelated = write("Read each question before recording the final answer.");
    async function open(id: string, conversationId: string) {
      setCallerConversationResolverForTests(() => conversationId);
      const response = await openMemory(memoryOpenRequest(
        { id, requestId: "read-rule", project: formProject, reader: "legatus", conversationId },
        { [VIEWER_SPAWN_CAPABILITY_HEADER]: "k".repeat(43) },
      ));
      expect(response.status).toBe(200);
      expect((await response.json()).item.body).toBe(activeRule(id).rule);
    }
    const other = "conversation_second_reader";
    await open(first, conversation);
    await open(second, other);
    await open(unrelated, "conversation_unrelated");
    const pass = claimPass({ project: formProject, now: START + 1, repoDir: null })!;
    applyCuration(pass, { scopes: order(scope), rewrite: [
      { id: first, rule: "Check the latest choices before opening another review.", note: why },
    ] }, at(2));
    const snapshot = activeRule(first).versions![0]!;
    const merge = (into: string, from: string[], stamp: number) => {
      const [{ revision, order: active }] = order(scope);
      applyCuration(pass, { scopes: [{ scope, revision, order: active.filter(id => !from.includes(id)) }],
        merge: [{ into, from, rule: "Review the available choices and record the selected option.", note: why }] }, at(stamp));
    };
    merge(middle, [first, second], 3);
    merge(last, [middle], 4);

    expect(legatusDecisionRule(formProject, conversation, last)?.ruleId).toBe(last);
    expect(legatusDecisionRule(formProject, other, last)?.ruleId).toBe(last);
    expect(legatusDecisionRule(formProject, conversation, snapshot)?.ruleId).toBe(last);
    expect(() => legatusDecisionRule(formProject, "conversation_unrelated", last)).toThrow("Open the active rule");
    expect(() => legatusDecisionRule(serviceProject, conversation, first)).toThrow("without a ruleId");

    startSeat();
    updateOperatorSettings({ legatus: { enabled: true, changedBy: { kind: "operator" } } }, at(5));
    const round = form(43);
    const context = { kind: "legatus" as const, conversationId: conversation, ruleId: first, authorize() {} };
    expect(decidePrototype(context, null, { reviewId: round.id, chosen: [], skip: true, comment: "" },
      { ...prototypeWorld, orchestrator: () => null })).toBe(true);
    const savedWording = activeRule(last).rule;
    expect(findSeatRound(round.id)?.decision?.decidedBy).toEqual({ kind: "legatus", conversationId: conversation, ruleId: last,
      ruleHash: crypto.createHash("sha256").update(savedWording).digest("hex") });
    applyCuration(pass, { scopes: order(scope), rewrite: [
      { id: last, rule: "Summarize the available options before recording a decision.", note: why },
    ] }, at(6));
    expect(activeRule(last).rule).not.toBe(savedWording);
    expect(readLegatusDecisions(1).decisions[0]).toMatchObject({ reviewId: round.id, rule: { id: last, text: savedWording } });

    // Earlier rows can carry just the forward link. A stale backlink left by
    // a restore must likewise stop counting as evidence for the survivor.
    const store = roleMemoryCollection()!;
    store.boundedPatch(1, tx => tx.put({ ...activeRule(middle), mergedFrom: [second] }));
    // Later opens in either conversation cannot displace the earlier receipt.
    const ledger = new Database(path.join(sandbox, "memory-index.sqlite"));
    try {
      const insert = ledger.query(`INSERT INTO memory_offers
        SELECT ?, request_id, conversation_id, ?, channel, score, outcome, ?
        FROM memory_offers WHERE memory_id=? AND conversation_id=? AND channel='search'`);
      ledger.transaction(() => {
        for (let i = 0; i < 256; i++) {
          const noise = `r_${i.toString(16).padStart(16, "0")}`;
          for (const [source, reader] of [[first, conversation], [second, other]] as const) {
            insert.run(noise, at(7 + i), at(7 + i), source, reader);
          }
        }
      })();
      const queries = new Set<string>();
      const prepare = Database.prototype.prepare;
      const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database, sql: string, ...args: unknown[]) {
        if (sql.includes("FROM memory_offers")) queries.add(sql);
        return Reflect.apply(prepare, this, [sql, ...args]);
      } as typeof Database.prototype.prepare);
      try {
        expect(() => legatusDecisionRule(formProject, "conversation_unrelated", last)).toThrow("Open the active rule");
      } finally { spy.mockRestore(); }
      expect(queries.size).toBeGreaterThan(0);
      for (const sql of queries) {
        const plan = ledger.query<{ detail: string }, [string, string]>(`EXPLAIN QUERY PLAN ${sql}`).all(conversation, first);
        expect(plan.some(row => /SEARCH memory_offers .*conversation_id=\? AND memory_id=\?/.test(row.detail))).toBe(true);
      }
    } finally { ledger.close(); }
    expect(legatusDecisionRule(formProject, conversation, last)?.ruleId).toBe(last);
    store.boundedPatch(1, tx => tx.put({ ...activeRule(first), versions: activeRule(last).versions }));
    expect(() => legatusDecisionRule(formProject, conversation, last)).toThrow("Open the active rule");

    restoreRule(second, at(6));
    expect(() => legatusDecisionRule(formProject, other, last)).toThrow("Open the active rule");
    expect(legatusDecisionRule(formProject, other, second)?.ruleId).toBe(second);
  });

  test("an open still proves the oldest retained wording after 257 same-id rewrites", async () => {
    const owner = lesson();
    async function open(reader: string) {
      setCallerConversationResolverForTests(() => reader);
      const response = await openMemory(memoryOpenRequest(
        { id: owner.id, requestId: "read-wording", project: serviceProject, reader: "legatus", conversationId: reader },
        { [VIEWER_SPAWN_CAPABILITY_HEADER]: "k".repeat(43) },
      ));
      expect((await response.json()).item.body).toBe(activeRule(owner.id).rule);
    }
    await open(conversation);
    const store = roleMemoryCollection()!;
    const current = store.boundedPatch(1024, tx => {
      let row = activeRule(owner.id);
      for (let i = 1; i <= 257; i++) {
        row = versionedRule(tx, row, { ...row, rule: `Consult revision ${i} before recording the review decision.` },
          { by: "curator", at: at(i) }).updated;
      }
      return row;
    });
    const first = current.versions![0]!;
    const citation = { ruleId: owner.id, ruleHash: crypto.createHash("sha256").update(current.rule).digest("hex") };
    expect(legatusDecisionRule(serviceProject, conversation, owner.id)).toEqual(citation);
    expect(legatusDecisionRule(serviceProject, conversation, first)).toEqual(citation);
    const other = "conversation_latest_reader";
    expect(() => legatusDecisionRule(serviceProject, other, first)).toThrow("Open the active rule");
    await open(other);
    expect(legatusDecisionRule(serviceProject, other, first)).toEqual(citation);

    // Upgrade an existing store whose original snapshot predates the digest.
    const filename = path.join(sandbox, "state.sqlite");
    const db = new Database(filename);
    try {
      db.exec("DROP INDEX role_memory_snapshot_wording");
      db.query("UPDATE state_rows SET value_json=json_remove(value_json,'$.snapshotHash') WHERE collection='role_memory' AND row_key=?").run(`r:${first}`);
    } finally { db.close(); }
    initializeStateCollections(filename, []);
    expect(legatusDecisionRule(serviceProject, conversation, owner.id)).toEqual(citation);
  });

  test("a cyclic merge and an overlong predecessor path refuse with a next step", () => {
    const survivor = lesson();
    const seed = activeRule(survivor.id);
    const id = (n: number) => `r_${n.toString(16).padStart(16, "0")}`;
    const length = 300;
    const chain = Array.from({ length }, (_, i) => ({
      ...seed, id: id(i), state: "merged" as const, mergedInto: i === length - 1 ? survivor.id : id(i + 1),
    }));
    roleMemoryCollection()!.patchSync(() => ({ records: [...chain,
      { ...seed, id: id(length), state: "merged", mergedInto: id(length) }] }));
    for (const old of [id(0), id(length)]) {
      expect(() => legatusDecisionRule(serviceProject, conversation, old)).toThrow("without a ruleId");
    }
  });
});
