import { textLengthError } from "@/lib/textLimits";
import type { Pipeline, PipelineStage, PipelineStageAttempt } from "@/lib/pipelines/types";
import { isReviewGate } from "@/lib/roles/sizing";
import { ROLE_IDS } from "@/lib/roles/types";

import { automaticMemoryExcluded, roleIsClean } from "./eligibility";
import { deliveredAttemptRules } from "./deliveryLedger";
import { ruleWordingHash } from "./roleViewSource";
import { closestRules, LESSON_MATCH_MIN_CHARS, lettersAndDigits } from "./roleConsolidate";
import { lessonRequestLines, type HandedFindings } from "./roleRender";
import { learnedRulesSnapshot, leaveCorrectionLessons, leaveOperatorLessons, leaveSeatLessons, leaveLessons, lessonRequest, recordLessonRequest, replaceSavedLesson, roleMemoryCollection, RoleMemoryRefusal, type LeftLesson } from "./roleStore";
import { assertGenericRule, problemInput, WORKING_WAY_STEER } from "./roleProblems";
import { scopeKind } from "./roleScopes";
import { roleMemoryEnabled, roleMemoryRollout, roleMemorySelectorEnabled } from "./settings";
import { operatorMemoryEnabled } from "./operatorMemory";
import { lessonText, lessonTextLength, OPERATOR_QUOTE_MAX_CHARS, OPERATOR_QUOTE_MIN_CHARS, RULE_MAX_CHARS, RULE_MIN_CHARS, WHY_MAX_CHARS, type LessonInput, type LessonRequestRow, type OperatorQuote, type ReplaceInput, type RewriteInput, type ProblemInput, type RuleSource } from "./roleTypes";

/* The three points where role memory meets a pipeline stage: the selector at
   spawn, the request in the answer to an accepted stage_report, and the
   answer the agent leaves with leave_lesson. Each reads the pipeline record
   and writes only role memory's own collection. */

function attemptOf(pipeline: Pipeline, stageId: string, n: number): PipelineStageAttempt | null {
  return pipeline.runs.find((run) => run.stageId === stageId)?.attempts.find((attempt) => attempt.n === n && !attempt.historical) ?? null;
}

/** Whether a stage reads and writes learned rules, by role and by the engine's review-gate classification. */
export function stageMemoryExcluded(stage: Pick<PipelineStage, "kind" | "onFail"> | null, roleId: string | null): boolean {
  return automaticMemoryExcluded({ roleId, stage });
}

/** What a stage launch carries from memory: whether it is clean (no automatic
    memory of any kind, its engine's own included), and a text-free selector.
    Reading the rules is deferred to each engine start. */
export function stageMemoryForLaunch(pipeline: Pick<Pipeline, "id" | "project">, stage: Pick<PipelineStage, "id" | "kind" | "onFail">, roleId: string | null): { cleanMemory: boolean; learnedRules: { project: string; roleId: string | null } | null } {
  const cleanMemory = stageMemoryExcluded(stage, roleId);
  return { cleanMemory, learnedRules: cleanMemory || !roleMemorySelectorEnabled() ? null : { project: pipeline.project, roleId } };
}

function handedFindings(pipeline: Pipeline, attempt: PipelineStageAttempt): HandedFindings | null {
  const edge = attempt.activatedBy;
  if (!edge || edge.edge !== "fail") return null;
  const source = attemptOf(pipeline, edge.stageId, edge.attempt);
  const verdict = source?.verdict ?? source?.report?.verdict;
  const ranked = verdict?.rankedFindings ?? [];
  return { stageId: edge.stageId, findings: ranked.length ? ranked.map(finding => ({ severity: finding.severity ?? "unranked", text: finding.text })) : (verdict?.findings ?? []).map(text => ({ severity: "unranked", text })) };
}

/** Link the review's concrete findings to possible checks. A link needs an
 * unbroken worker → independent review → fix lineage, with the exact same
 * wording actually delivered on both worker attempts. It never casts a vote. */
function reviewChecksForFix(pipeline: Pipeline, stageId: string, attempt: PipelineStageAttempt,
  handed: HandedFindings, now: string): LessonRequestRow["reviewChecks"] {
  const edge = attempt.activatedBy;
  if (!edge || edge.edge !== "fail" || !pipeline.taskIds?.[0] || roleMemoryRollout().legacySelection) return;
  const review = attemptOf(pipeline, edge.stageId, edge.attempt);
  const gate = pipeline.stages.find(stage => stage.id === edge.stageId);
  const previous = review?.activatedBy;
  if (!review?.conversationId || !gate || !isReviewGate(gate) || (review.verdict ?? review.report?.verdict)?.status !== "fail"
    || !previous || previous.edge !== "pass" || review.conversationId === attempt.conversationId) return;
  const worker = attemptOf(pipeline, previous.stageId, previous.attempt);
  const role = attempt.effectiveRole.roleId ?? null;
  if (!worker?.conversationId || worker.conversationId === review.conversationId || worker.state !== "passed"
    || !attempt.conversationId || worker.effectiveRole.roleId !== role || worker === attempt) return;
  const first = deliveredAttemptRules({ pipelineId: pipeline.id, stageId: previous.stageId, attempt: worker.n }, worker.conversationId);
  if (!first.size) return;
  const next = deliveredAttemptRules({ pipelineId: pipeline.id, stageId, attempt: attempt.n }, attempt.conversationId);
  if (!next.size) return;
  const eligible = learnedRulesSnapshot(pipeline.project, role, Infinity, undefined, false, now).candidates
    .flatMap(scope => scope.rules).flatMap(row => {
      const hash = first.get(row.id);
      return hash && hash === next.get(row.id) && hash === ruleWordingHash(row.rule) ? [{ id: row.id, hash, rule: row.rule }] : [];
    });
  if (!eligible.length) return;
  const matches = handed.findings.map((row, i) => ({ ...row, finding: i + 1 }))
    .sort((a, b) => a.severity.localeCompare(b.severity)).slice(0, 5)
    .flatMap(({ text, finding }) => closestRules(text, eligible, 2, 2).map(({ id, hash }) => ({ id, hash, finding })));
  if (!matches.length) return;
  return { stageId: edge.stageId, attempt: edge.attempt, workerStageId: previous.stageId, workerAttempt: previous.attempt, matches };
}

/** The lesson request for an accepted stage_report, once per attempt; null for a clean stage, the kill switch set, or a repeat. */
export function lessonRequestForReport(pipeline: Pipeline, stageId: string, n: number, conversationId: string, now = new Date().toISOString()): string[] | null {
  const stage = pipeline.stages.find((candidate) => candidate.id === stageId) ?? null;
  const attempt = attemptOf(pipeline, stageId, n);
  if (!stage || !attempt || attempt.conversationId !== conversationId) return null;
  const roleId = attempt.effectiveRole.roleId ?? null;
  if (stageMemoryExcluded(stage, roleId) || !roleMemoryEnabled()) return null;
  const handed = handedFindings(pipeline, attempt);
  let reviewChecks: LessonRequestRow["reviewChecks"];
  if (handed?.findings.length) {
    try { reviewChecks = reviewChecksForFix(pipeline, stageId, attempt, handed, now); }
    catch { console.warn("[role-memory] review evidence unavailable, continuing with the normal lesson request"); }
  }
  const created = recordLessonRequest({ pipelineId: pipeline.id, taskId: pipeline.taskIds?.[0], stageId, attempt: n, project: pipeline.project, roleId, conversationId, at: now,
    ...(reviewChecks ? { reviewChecks } : {}) });
  if (!created) return null;
  const lines = lessonRequestLines(handed);
  if (reviewChecks) {
    const checks = reviewChecks.matches.map(hit => `finding ${hit.finding}: ${hit.id}`).join(", ");
    lines.splice(1, 0, `Possible checks supplied to both attempts, by original finding number: ${checks}. Verify the condition against the review. Similar wording alone does not establish a repeat.`);
  }
  return lines;
}

function text(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== "string") throw new RoleMemoryRefusal("LESSON_INVALID", `${field} must be text`);
  const trimmed = lessonText(value);
  const length = lessonTextLength(trimmed);
  if (length < min || length > max) throw new RoleMemoryRefusal("LESSON_INVALID", textLengthError(field, length, max, "normalized Unicode code points", min));
  return trimmed;
}

/** A stored rule and why are kept off everything that leaves this machine by
    their words (roleStore.ts); text with too few to recognise is refused. */
function recognisable(value: string, field: string): string {
  const count = lettersAndDigits(value);
  if (count < LESSON_MATCH_MIN_CHARS) throw new RoleMemoryRefusal("LESSON_INVALID", `${field} needs at least ${LESSON_MATCH_MIN_CHARS} letters or digits after NFKC matching normalization; it has ${count}. Say it in words`);
  return value;
}

export interface LessonAnswerArgs { correction?: unknown; lesson?: unknown; rewrite?: unknown; none?: unknown; lessons?: unknown; problem?: unknown; applied?: unknown; misled?: unknown; repeated?: unknown; replace?: unknown; operatorQuote?: unknown }

/** Finds the operator's delivered message to a seat of the project that holds the quote. */
export type OperatorQuoteFinder = (project: string, conversationId: string, quote: string) => OperatorQuote | null;

/** Only a project seat amends operator guidance on the operator's word. */
function refuseOperatorQuote(args: LessonAnswerArgs): void {
  if (args.operatorQuote !== undefined) throw new RoleMemoryRefusal("LESSON_INVALID", "operatorQuote goes only with a project seat's rewrite or replacement");
}

function operatorQuoteText(value: unknown): string {
  const quote = text(value, "operatorQuote", 1, OPERATOR_QUOTE_MAX_CHARS);
  const count = lettersAndDigits(quote);
  if (count < OPERATOR_QUOTE_MIN_CHARS) throw new RoleMemoryRefusal("LESSON_INVALID", `operatorQuote needs at least ${OPERATOR_QUOTE_MIN_CHARS} letters or digits of the operator's own words; it has ${count}`);
  return quote;
}

export function lessonUsage(args: Pick<LessonAnswerArgs, "applied" | "misled" | "repeated">): { applied?: string[]; misled?: string[]; repeated?: string[] } {
  const parse = (value: unknown): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 5 || value.some(id => typeof id !== "string" || !/^r_[a-f0-9]{16}$/.test(id)) || new Set(value).size !== value.length) throw new RoleMemoryRefusal("LESSON_INVALID", "applied, misled and repeated must each contain up to five distinct exact rule ids");
    return value;
  };
  const applied = parse(args.applied), misled = parse(args.misled), repeated = parse(args.repeated);
  if (applied?.some(id => misled?.includes(id))) throw new RoleMemoryRefusal("LESSON_INVALID", "a rule cannot be both applied and misled in one answer");
  if (repeated?.some(id => applied?.includes(id) || misled?.includes(id))) throw new RoleMemoryRefusal("LESSON_INVALID", "use a rule id in only one measurement");
  return { ...(applied ? { applied } : {}), ...(misled ? { misled } : {}), ...(repeated ? { repeated } : {}) };
}

/** Fixed identifiers of a single change/run; semantic generality belongs to the agent and curator. */
export function taskIdentifier(rule: string): string | null {
  const plain = rule.normalize("NFKC");
  const direct = plain.match(/#\d+|\b(?:PR|pull\s+request|issue)\s*#?\s*\d+|\b(?:pull|issues)\/\d+|\br_[a-f0-9]+\b|\bconversation_[a-z0-9_-]+|\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/iu);
  if (direct) return direct[0];
  return [...plain.matchAll(/\b[a-f0-9]{7,40}\b/giu)].find(match => /[a-f]/i.test(match[0]) && /\d/.test(match[0]))?.[0] ?? null;
}

function ruleText(value: unknown, field: string): string {
  const rule = recognisable(text(value, field, RULE_MIN_CHARS, RULE_MAX_CHARS), field);
  if (taskIdentifier(rule)) throw new RoleMemoryRefusal("LESSON_ABOUT_ONE_TASK", "the rule names one task or run; this belongs in your stage report. If it holds on other tasks, say it without that identifier");
  return rule;
}

/** The end of a temporary rule, kept as one UTC spelling so equal ends compare equal. */
export function ruleEnd(value: unknown, now: string): string {
  const at = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) throw new RoleMemoryRefusal("LESSON_INVALID", "until must be an ISO date and time with Z or a numeric offset");
  if (at <= Date.parse(now)) throw new RoleMemoryRefusal("LESSON_INVALID", "until must be in the future");
  return new Date(at).toISOString();
}

/** The link between a lesson already saved and the older rule it replaces. */
function parseReplace(args: LessonAnswerArgs): ReplaceInput {
  const value = args.replace as Record<string, unknown> | null;
  if ([args.none, args.rewrite, args.lesson, args.problem, args.applied, args.misled, args.repeated, args.lessons].some(item => item !== undefined)
    || !value || typeof value !== "object" || Array.isArray(value)) {
    throw new RoleMemoryRefusal("LESSON_INVALID", "replace {id, replaces} is an answer of its own");
  }
  return { id: text(value.id, "replace.id", 1, 128), replaces: text(value.replaces, "replace.replaces", 1, 128) };
}

/** Exactly one answer, validated before the request can be consumed. */
export function parseLessons(args: LessonAnswerArgs, writerRole: string | null, now = new Date().toISOString()): { lessons: LessonInput[]; none: string | null; rewrite?: RewriteInput; problem?: ProblemInput } {
  if (args.correction !== undefined && args.correction !== true) throw new RoleMemoryRefusal("LESSON_INVALID", "correction must be true when supplied");
  if (args.correction && (!args.lesson || args.applied !== undefined || args.misled !== undefined || args.repeated !== undefined)) throw new RoleMemoryRefusal("LESSON_INVALID", "a correction requires lesson and carries no delivery measurement");
  if (args.lessons !== undefined || [args.none, args.rewrite, args.lesson, args.problem].filter(value => value !== undefined).length !== 1) {
    throw new RoleMemoryRefusal("LESSON_INVALID", "give exactly one of none, rewrite, lesson or problem");
  }
  if (args.none !== undefined) return { lessons: [], none: text(args.none, "none", 1, WHY_MAX_CHARS) };
  if (args.problem !== undefined) return { lessons: [], none: null, problem: problemInput(args.problem) };
  const value = args.rewrite ?? args.lesson;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RoleMemoryRefusal("LESSON_INVALID", "answer must be an object");
  const item = value as Record<string, unknown>;
  const rule = ruleText(item.rule, "rule");
  const why = recognisable(text(item.why, "why", 1, WHY_MAX_CHARS), "why");
  if (args.rewrite !== undefined) {
    assertGenericRule(rule, "role");
    return { lessons: [], none: null, rewrite: { id: text(item.id, "id", 1, 128), rule, why } };
  }
  const scope = item.scope as LessonInput["scope"];
  if (!["role", "project", "machine"].includes(scope)) throw new RoleMemoryRefusal("LESSON_INVALID", "lesson.scope must be role, project or machine");
  assertGenericRule(rule, scope);
  let role: string | undefined;
  if (item.role !== undefined) {
    if (scope !== "role") throw new RoleMemoryRefusal("LESSON_INVALID", "lesson.role goes only with scope role");
    if (typeof item.role !== "string" || !(ROLE_IDS as readonly string[]).includes(item.role)) throw new RoleMemoryRefusal("LESSON_INVALID", "lesson.role must be a role id");
    role = item.role;
  }
  if (!args.correction && scope === "role" && roleIsClean(role ?? writerRole)) throw new RoleMemoryRefusal("LESSON_CLEAN_ROLE", "this role receives no learned rules; its own know-how has no memory scope");
  if (scope === "role" && !role && !writerRole) throw new RoleMemoryRefusal("LESSON_INVALID", "this stage has no role; name one in role, or use scope project");
  return { lessons: [{ scope, ...(role ? { role } : {}), rule, why,
    ...(item.replaces !== undefined ? { replaces: text(item.replaces, "lesson.replaces", 1, 128) } : {}),
    ...(item.until !== undefined ? { until: ruleEnd(item.until, now) } : {}) }], none: null };
}

export interface LeaveLessonResult {
  pipelineId: string;
  stageId: string;
  attempt: number;
  left: LeftLesson[];
  none: string | null;
  problem?: ProblemInput;
}

/** leave_lesson: the calling conversation's attempt that was asked for a lesson, resolved by the server. */
export function leaveLessonForConversation(pipelines: readonly Pipeline[], conversationId: string | null, args: LessonAnswerArgs, now = new Date().toISOString()): LeaveLessonResult {
  refuseOperatorQuote(args);
  if (!conversationId) throw new RoleMemoryRefusal("LESSON_NOT_AN_ATTEMPT", "a lesson is left by a stage that was asked for one, or by a project's designated orchestrator seat; this conversation is neither");
  const held = pipelines.flatMap((pipeline) => pipeline.runs.flatMap((run) => run.attempts
    .filter((attempt) => (!attempt.historical || args.correction === true) && attempt.conversationId === conversationId)
    .map((attempt) => ({ pipeline, stage: pipeline.stages.find((candidate) => candidate.id === run.stageId) ?? null, stageId: run.stageId, attempt }))));
  if (!held.length) throw new RoleMemoryRefusal("LESSON_NOT_AN_ATTEMPT", "a lesson is left by a stage that was asked for one, or by a project's designated orchestrator seat; this conversation is neither");
  if (args.replace !== undefined) {
    // The lesson is saved and its request spent; authorship alone admits the link.
    if (!roleMemoryEnabled()) throw new RoleMemoryRefusal("LESSON_SWITCHED_OFF", "learned rules are switched off on this installation");
    const { pipeline, stageId, attempt } = held.at(-1)!;
    const source: RuleSource = { project: pipeline.project, pipelineId: pipeline.id, stageId, attempt: attempt.n, roleId: attempt.effectiveRole.roleId ?? null, fixRound: false, conversationId };
    return { pipelineId: pipeline.id, stageId, attempt: attempt.n, ...replaceSavedLesson({ source, replace: parseReplace(args), now }) };
  }
  if (args.correction === true) {
    // Operators can correct a result after its stage has settled. The authenticated
    // conversation still proves its provenance; no closing request is spent.
    const current = held.filter(entry => entry.stage);
    if (current.length !== 1) throw new RoleMemoryRefusal("LESSON_AMBIGUOUS", "a correction lesson requires one recorded stage attempt for this conversation");
    if (!roleMemoryEnabled()) throw new RoleMemoryRefusal("LESSON_SWITCHED_OFF", "learned rules are switched off on this installation");
    const target = current[0];
    const roleId = target.attempt.effectiveRole.roleId ?? null;
    const parsed = parseLessons(args, roleId, now);
    const result = leaveCorrectionLessons({ source: {
      project: target.pipeline.project, pipelineId: target.pipeline.id, taskId: target.pipeline.taskIds?.[0], stageId: target.stageId, attempt: target.attempt.n,
      roleId, fixRound: target.attempt.activatedBy?.edge === "fail", conversationId,
    }, lessons: parsed.lessons, now });
    return { pipelineId: target.pipeline.id, stageId: target.stageId, attempt: target.attempt.n, ...result };
  }
  const requested = held.map((entry) => ({ ...entry, request: lessonRequest(entry.pipeline.id, entry.stageId, entry.attempt.n) }))
    .filter((entry) => entry.request).sort((a, b) => b.request!.at.localeCompare(a.request!.at));
  const target = requested[0] ?? (held.length === 1 ? held[0]! : null);
  const latest = target ?? held.at(-1)!;
  const roleId = latest.attempt.effectiveRole.roleId ?? null;
  if (stageMemoryExcluded(latest.stage, roleId)) throw new RoleMemoryRefusal("LESSON_CLEAN_STAGE", "a review stage reads no learned rules and leaves only explicit operator correction lessons");
  if (!roleMemoryEnabled()) throw new RoleMemoryRefusal("LESSON_SWITCHED_OFF", "learned rules are switched off on this installation");
  // A stage report and its lesson request live in separate transactions.
  // Only the single current attempt with its own durable report can repair
  // a missing request. The caller never supplies the time or identity.
  const report = target?.attempt.report;
  const reportedAt = !requested.length && target?.stage && !target.attempt.completedAt
    && target.attempt.state === "running" && report?.actor.kind === "agent" && report.actor.conversationId === conversationId
    && Number.isFinite(Date.parse(report.at)) ? report.at : undefined;
  if (!target || (!requested.length && !reportedAt)) throw new RoleMemoryRefusal("LESSON_NOT_REQUESTED", "report the stage with stage_report first; its answer asks for the lesson");
  const parsed = parseLessons(args, roleId, now);
  const usage = lessonUsage(args);
  if (parsed.rewrite) {
    const row = roleMemoryCollection()?.get(`r:${parsed.rewrite.id}`);
    if (row?.kind === "rule") assertGenericRule(parsed.rewrite.rule, scopeKind(row.scope));
  }
  const result = leaveLessons({
    request: { pipelineId: target.pipeline.id, stageId: target.stageId, attempt: target.attempt.n, reportedAt, taskId: target.pipeline.taskIds?.[0] },
    source: {
      project: target.pipeline.project, pipelineId: target.pipeline.id, stageId: target.stageId, attempt: target.attempt.n,
      roleId, fixRound: target.attempt.activatedBy?.edge === "fail", conversationId,
    },
    lessons: parsed.lessons, none: parsed.none, rewrite: parsed.rewrite, problem: parsed.problem, ...usage, now,
  });
  return { pipelineId: target.pipeline.id, stageId: target.stageId, attempt: target.attempt.n, ...result };
}

/** The binding supplies the fresh server-authorized designation, never the caller's arguments. */
export function leaveLessonForSeat(seat: { project: string | null; conversationId: string; roleId?: "orchestrator" | "legatus" }, args: LessonAnswerArgs, now = new Date().toISOString(), findQuote?: OperatorQuoteFinder) {
  if (!seat.project || seat.project === "*") throw new RoleMemoryRefusal("LESSON_NOT_A_SEAT", "the designated seat has no concrete project");
  if (!roleMemoryEnabled()) throw new RoleMemoryRefusal("LESSON_SWITCHED_OFF", "learned rules are switched off on this installation");
  try {
    const usage = lessonUsage(args);
    if (usage.applied?.length || usage.misled?.length || usage.repeated?.length) throw new RoleMemoryRefusal("RULE_NOT_DELIVERED", "usage measurement belongs to a stage attempt's delivered rules");
    const roleId = seat.roleId ?? "orchestrator";
    const source = { origin: "seat" as const, project: seat.project, roleId, fixRound: false as const, conversationId: seat.conversationId };
    const verifiedQuote = (): OperatorQuote | undefined => {
      if (args.operatorQuote === undefined) return undefined;
      const found = findQuote?.(source.project, source.conversationId, operatorQuoteText(args.operatorQuote)) ?? null;
      if (!found) throw new RoleMemoryRefusal("OPERATOR_QUOTE_NOT_FOUND", "no delivered operator message to this project's seat contains operatorQuote; copy the operator's own words exactly from their message");
      return found;
    };
    if (args.replace !== undefined) {
      const replace = parseReplace(args), operatorQuote = verifiedQuote();
      return { project: seat.project, roleId, ...replaceSavedLesson({ source, replace, ...(operatorQuote ? { operatorQuote } : {}), now }) };
    }
    const parsed = parseLessons(args, roleId, now);
    if (parsed.none !== null) throw new RoleMemoryRefusal("LESSON_INVALID", "an unasked seat gives lesson or rewrite; there is no request to decline");
    if (parsed.problem) throw new RoleMemoryRefusal("LESSON_IS_PROBLEM", "a seat handles its own defects");
    if (parsed.rewrite) {
      const row = roleMemoryCollection()?.get(`r:${parsed.rewrite.id}`);
      if (row?.kind === "rule") assertGenericRule(parsed.rewrite.rule, scopeKind(row.scope));
    }
    if (args.operatorQuote !== undefined && !parsed.rewrite && !parsed.lessons[0]?.replaces) throw new RoleMemoryRefusal("LESSON_INVALID", "operatorQuote goes only with rewrite, or with a lesson or replace that names the rule it replaces");
    const operatorQuote = verifiedQuote();
    const result = leaveSeatLessons({ ...(args.correction ? { correction: true as const } : {}), source, lessons: parsed.lessons, rewrite: parsed.rewrite, ...(operatorQuote ? { operatorQuote } : {}), now });
    return { project: seat.project, roleId, ...result };
  } catch (error) {
    if (error instanceof RoleMemoryRefusal && error.code === "LESSON_IS_PROBLEM") throw new RoleMemoryRefusal(error.code, `this names a defect: find or create its board task with create_task. Tell the operator in chat when it is critical. For a practice that holds on other tasks, express the generic check without the project's fact. ${WORKING_WAY_STEER}`);
    if (error instanceof RoleMemoryRefusal && error.code === "LESSON_ABOUT_ONE_TASK") throw new RoleMemoryRefusal(error.code, "the rule names one task or run; it belongs on that task's card. If it holds elsewhere, say it without the identifier");
    throw error;
  }
}


/** Non-pipeline role identity and project come from the authenticated registry caller. */
export function leaveCorrectionForRole(caller: { project: string | null; conversationId: string; roleId: string | null }, args: LessonAnswerArgs, now = new Date().toISOString()) {
  const roleId = caller.roleId;
  refuseOperatorQuote(args);
  if (args.correction !== true || !caller.project || caller.project === "*" || !roleId || !(ROLE_IDS as readonly string[]).includes(roleId)) throw new RoleMemoryRefusal("LESSON_NOT_AN_ATTEMPT", "a correction needs a registered role and concrete project");
  if (!roleMemoryEnabled()) throw new RoleMemoryRefusal("LESSON_SWITCHED_OFF", "learned rules are switched off on this installation");
  const source = { origin: "conversation" as const, project: caller.project, roleId, fixRound: false as const, conversationId: caller.conversationId };
  const result = args.replace !== undefined ? replaceSavedLesson({ source, replace: parseReplace(args), now })
    : leaveCorrectionLessons({ source, lessons: parseLessons(args, roleId, now).lessons, now });
  return { project: caller.project, roleId: caller.roleId, ...result };
}

/** The binding supplies the server-resolved operator root conversation and its
    project; this only runs in Delegatus mode (memory-source-switch.md §3.3). */
export function leaveLessonForOperator(caller: { project: string | null; conversationId: string }, args: LessonAnswerArgs, now = new Date().toISOString()) {
  if (!caller.project || caller.project === "*" || !operatorMemoryEnabled()) throw new RoleMemoryRefusal("LESSON_NOT_AN_ATTEMPT", "a lesson is left by a stage that was asked for one, by a project's designated orchestrator seat, or by the operator's own conversation while Delegatus memory is on; this conversation is none of them");
  if (!roleMemoryEnabled()) throw new RoleMemoryRefusal("LESSON_SWITCHED_OFF", "learned rules are switched off on this installation");
  try {
    refuseOperatorQuote(args);
    const usage = lessonUsage(args);
    if (usage.applied?.length || usage.misled?.length || usage.repeated?.length) throw new RoleMemoryRefusal("RULE_NOT_DELIVERED", "usage measurement belongs to a stage attempt's delivered rules");
    const source = { origin: "operator" as const, project: caller.project, roleId: null, fixRound: false as const, conversationId: caller.conversationId };
    if (args.replace !== undefined) return { project: caller.project, roleId: null, ...replaceSavedLesson({ source, replace: parseReplace(args), now }) };
    const lesson = args.lesson as { scope?: unknown } | undefined;
    if (lesson && typeof lesson === "object" && lesson.scope === "role") throw new RoleMemoryRefusal("LESSON_WRONG_LEVEL", "an operator conversation leaves project or machine rules; a role's practice is its seat's or its stages'");
    const parsed = parseLessons(args, null, now);
    if (parsed.none !== null) throw new RoleMemoryRefusal("LESSON_INVALID", "an unasked conversation gives lesson or rewrite; there is no request to decline");
    if (parsed.problem) throw new RoleMemoryRefusal("LESSON_IS_PROBLEM", "a defect is not a rule");
    if (parsed.rewrite) {
      const row = roleMemoryCollection()?.get(`r:${parsed.rewrite.id}`);
      if (row?.kind === "rule") assertGenericRule(parsed.rewrite.rule, scopeKind(row.scope));
    }
    const result = leaveOperatorLessons({ ...(args.correction ? { correction: true as const } : {}), source, lessons: parsed.lessons, rewrite: parsed.rewrite, now });
    return { project: caller.project, roleId: null, ...result };
  } catch (error) {
    if (error instanceof RoleMemoryRefusal && error.code === "LESSON_IS_PROBLEM") throw new RoleMemoryRefusal(error.code, `this names a defect: find or create its board task with create_task, or tell the operator in chat. For a practice that holds on other tasks, express the generic check without the project's fact. ${WORKING_WAY_STEER}`);
    if (error instanceof RoleMemoryRefusal && error.code === "LESSON_ABOUT_ONE_TASK") throw new RoleMemoryRefusal(error.code, "the rule names one task or run; it belongs on that task's card. If it holds elsewhere, say it without the identifier");
    throw error;
  }
}
