import { textLengthError } from "@/lib/textLimits";
import { memoryImportDrainSignal } from "./importStatus";
import { roleMemorySelectorEnabled } from "./settings";
import { createHash } from "node:crypto";
import { canonicalProject } from "@/lib/projects/aliases";
import { seatTickSignalVersion } from "@/lib/monitor/seatTick";
import { redactBounded } from "@/lib/monitor/redact";
import type { SeatTickSignalInput } from "@/lib/monitor/types";
import { canonicalScope, roleMemoryCollection, RoleMemoryRefusal } from "./roleStore";
import { roleProblemRowKeys } from "./roleViewSource";
import { lessonText, lessonTextLength, PROBLEM_MAX_CHARS, PROBLEM_EVIDENCE_MAX_CHARS, type ProblemInput, type ScopeKind, type RoleMemoryRow, type LessonRequestRow, type RoleMemoryRule } from "./roleTypes";

/** The other way out of a LESSON_IS_PROBLEM refusal, so a working way is kept. */
export const WORKING_WAY_STEER = "If an attempt failed and another way then worked, put the way that works in rule as an instruction, which may name the script or file it uses, and put what failed in why.";

/** Check both source wording and wording joined across inline Markdown markers. */
export function machineRuleNamesProject(rule: string): boolean {
  const normalized = rule.normalize("NFKC");
  const namesProject = (text: string) => /\b(?:this|our|the current)\s+(?:project|repository|repo)\b/iu.test(text)
    || /(?<!\p{L})(?:цей|цього|цьому|цим)\s+(?:про[єе]кт(?:у|і|ом|ові|а)?|репозиторі(?:й|ю|ї|єм|єві))(?!\p{L})/iu.test(text)
    || /(?:у|в)\s+этом\s+проекте/iu.test(text);
  return namesProject(normalized) || namesProject(normalized.replaceAll(/[*_`~]/gu, ""));
}

/** Structural hints catch statements about a file, home paths and defect
    statements; a file named as the instrument of an instruction passes. The agent
    and curator still judge whether the remaining imperative holds on other tasks. */
export function assertGenericRule(rule: string, scope: ScopeKind): void {
  const normalized = rule.normalize("NFKC");
  const file = /(?:^|[\s`"'(])((?:[A-Z]:)?[\\/]*(?:[\w.@~-]+[\\/])*[\w.@~-]+\.(?:[cm]?[jt]sx?|json|ya?ml|toml|mdx?|ftl|py|sh|sql|go|rs|css|html|xml))(?=[:\s`"'),;.!?]|$)/gu;
  // A closed class of determiners and pronouns opens a statement about a subject.
  const statement = /^(?:the|this|that|these|those|our|its|their|it|they|we|a|an|цей|ця|це|ці|наш[аеіи]?|этот|эта|это|эти)\s/iu.test(normalized);
  const aboutFile = [...normalized.matchAll(file)].some(match => {
    const reference = match[1]!;
    // Keep known runtime names generic without exempting arbitrary component files.
    if (!/[\\/]/u.test(reference) && /^(?:Node|Next)\.js$/u.test(reference)) return false;
    return statement
      || normalized.replace(/^[\s`"'(]+/u, "").startsWith(reference)
      // A line number points into one revision of the file.
      || /^:\d/u.test(normalized.slice(match.index! + match[0].length));
  });
  const home = /(?:\/(?:home|Users)\/|[A-Z]:\\Users\\)/iu;
  const conditional = /^(?:when|whenever|if|unless|before|after|коли|якщо|когда|если)(?=\s|$)/iu.test(normalized)
    || /^(?:check|verify|validate|test|measure|keep|retain|use|run|read|write|preserve|require|ensure|confirm|always|never)\s.+\b(?:when|whenever|if|unless|while|before|after)\s/iu.test(normalized);
  const defect = !conditional && (/\b(?:is|are|was|were)\s+(?:broken|mismatched|missing|incorrect|inconsistent|failing|wrong)\b/iu.test(normalized)
    || /^(?:the|this|our)\s.+\b(?:fails?|omits?|accepts?|rejects?|disagrees?|requires?|uses?|supports?|lists?)\b/iu.test(normalized)
    || /(?:зламан|не\s+збіга|несумісн|сломан|не\s+совпада)/iu.test(normalized));
  if (scope === "machine" && machineRuleNamesProject(normalized)) {
    throw new RoleMemoryRefusal("LESSON_WRONG_LEVEL", "a machine rule must hold across projects; use the narrowest role/project level for a generic check, or problem {statement, evidence} for a concrete inconsistency");
  }
  if (aboutFile || home.test(normalized) || defect) throw new RoleMemoryRefusal("LESSON_IS_PROBLEM", `this names a concrete file or defect; answer problem {statement, evidence} for the project seat, or express the generic check without the project's fact. ${WORKING_WAY_STEER}`);
}

/** Concrete evidence belongs to the seat's agenda; it never becomes a rule. */
export function problemInput(value: unknown): ProblemInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RoleMemoryRefusal("LESSON_INVALID", "problem must give statement and evidence");
  const input = value as Record<string, unknown>;
  const field = (key: string, limit: number) => {
    const raw = input[key];
    if (typeof raw !== "string") throw new RoleMemoryRefusal("LESSON_INVALID", `problem.${key} must be text`);
    const actual = lessonTextLength(raw);
    if (!actual || actual > limit) throw new RoleMemoryRefusal("LESSON_INVALID", textLengthError(`problem.${key}`, actual, limit, "normalized Unicode code points", 1));
    return lessonText(raw);
  };
  return { statement: field("statement", PROBLEM_MAX_CHARS), evidence: field("evidence", PROBLEM_EVIDENCE_MAX_CHARS) };
}

/** The rule and request rows that carry a problem, and no other row. */
function problemRows(): RoleMemoryRow[] {
  const collection = roleMemoryCollection();
  return collection ? roleProblemRowKeys().flatMap(key => { const row = collection.get(key); return row ? [row] : []; }) : [];
}
/** The rule that holds alone while the operator has not answered, if one was named. */
function heldAlone(row: RoleMemoryRule): string | undefined {
  if (row.holdsOver?.some(id => row.conflictsWith?.includes(id))) return row.id;
  return row.conflictsWith?.find(id => { const other = roleMemoryCollection()?.get(`r:${id}`); return other?.kind === "rule" && other.state === "active" && !!other.holdsOver?.includes(row.id); });
}
/** The pair asks whether a rule may reach more readers, not which rule holds. */
function otherLevel(row: RoleMemoryRule): boolean {
  return !!row.conflictsWith?.some(id => { const other = roleMemoryCollection()?.get(`r:${id}`); return other?.kind === "rule" && other.state === "active" && canonicalScope(other.scope) !== canonicalScope(row.scope); });
}
/** Two rules a curator left in force for a person to settle. The
    report ends by itself once either of them leaves. */
function conflictStands(row: RoleMemoryRule): boolean {
  const collection = roleMemoryCollection();
  return row.state === "active" && !!row.conflictsWith?.some(id => { const other = collection?.get(`r:${id}`); return other?.kind === "rule" && other.state === "active"; });
}
function reportedProblem(row: RoleMemoryRow): row is (LessonRequestRow | RoleMemoryRule) & { problem: ProblemInput } {
  return row.kind !== "scope" && !!row.problem
    && (row.kind === "request" || !row.versionOf && (row.state === "archived" && row.reason === "problem" || conflictStands(row)));
}
function pendingProblem(row: RoleMemoryRow): row is (LessonRequestRow | RoleMemoryRule) & { problem: ProblemInput } {
  return reportedProblem(row) && !row.problemDeliveredAt;
}
function problemKey(row: LessonRequestRow | RoleMemoryRule): string {
  return row.kind === "request" ? `q:${row.pipelineId}:${row.stageId}:${row.attempt}` : `r:${row.id}`;
}
function problemEpisode(row: LessonRequestRow | RoleMemoryRule): string {
  return row.kind === "request" ? row.at : row.problemEpisode ?? row.changedAt;
}
function problemId(row: LessonRequestRow | RoleMemoryRule): string {
  return `memory-problem:${createHash("sha256").update(JSON.stringify([problemKey(row), problemEpisode(row)])).digest("hex").slice(0, 16)}`;
}
function problemSignal(row: (LessonRequestRow | RoleMemoryRule) & { problem: ProblemInput }): SeatTickSignalInput {
  const id = problemId(row);
  const alone = row.kind === "rule" && row.state === "active" ? heldAlone(row) : undefined;
  if (row.kind === "rule" && row.state === "active") return { id, actionable: true, episode: problemEpisode(row),
    label: otherLevel(row) ? redactBounded(`An operator's rule at another level: ${[row.id, ...row.conflictsWith ?? []].join(" and ")}. ${row.problem.statement} Both stay in force at their own levels. Ask the operator whether the rule may reach the wider level, then save the answer with leave_lesson rewrite and operatorQuote on the rule it concerns. Full report: seat_tick_settings verbose:true problemId=${id}. Evidence: ${row.problem.evidence}`, 1600) : redactBounded(`Conflicting operator rules ${[row.id, ...row.conflictsWith ?? []].join(" and ")}: ${row.problem.statement} ${alone ? `Until the operator answers, ${alone} holds alone.` : "Both stay in force."} Ask the operator which one holds, then call leave_lesson with replace {id, replaces} and operatorQuote. Full report: seat_tick_settings verbose:true problemId=${id}. Evidence: ${row.problem.evidence}`, 1600) };
  return { id,
    actionable: true,
    episode: problemEpisode(row),
    label: redactBounded(`Project problem: ${row.problem.statement} Decide whether to propose a task or issue and ask the operator before creating it. Full report: seat_tick_settings verbose:true problemId=${id}. Evidence: ${row.problem.evidence}`, 1600) };
}

/** A summarized wake names its exact report; Undo and replacement never return
    another report in its place. Delivery keeps the full record readable. */
export function readMemoryProblem(project: string, id: string): ProblemInput | null {
  const canonical = canonicalProject(project);
  const row = problemRows().filter(reportedProblem).find(row => problemId(row) === id
    && canonicalProject(row.kind === "request" ? row.project : row.source.project) === canonical);
  return row ? { ...row.problem } : null;
}

/** Prepare the same read view without a synchronous first-use collection fill. */
let preparingMemoryProblemRead: Promise<void> | undefined;
export async function prepareMemoryProblemRead(): Promise<void> {
  if (!preparingMemoryProblemRead) {
    // The read takes only the rows that carry a problem; nothing is filled ahead of it.
    preparingMemoryProblemRead = Promise.resolve().finally(() => { preparingMemoryProblemRead = undefined; });
  }
  await preparingMemoryProblemRead;
}

/** The existing seat agenda supplies delivery proofs, never attempts. Credit
    the original row before its generic agenda version can age out. */
export function memoryProblemSignals(project: string, shown: readonly string[], recipient: { conversationId: string; seatEpoch: number } | null = null): SeatTickSignalInput[] {
  if (!roleMemorySelectorEnabled()) return [];
  const collection = roleMemoryCollection();
  if (!collection) return memoryImportDrainSignal(project);
  const canonical = canonicalProject(project);
  const pending = problemRows().filter(pendingProblem).filter(row => canonicalProject(row.kind === "request" ? row.project : row.source.project) === canonical);
  const versions = new Set(shown);
  const delivered = pending.filter(row => versions.has(seatTickSignalVersion(problemSignal(row), recipient)));
  if (delivered.length) collection.boundedPatch(4096, tx => {
    for (const row of delivered) {
      const fresh = tx.get(problemKey(row));
      if (fresh && pendingProblem(fresh) && versions.has(seatTickSignalVersion(problemSignal(fresh), recipient))) tx.put({ ...fresh, problemDeliveredAt: new Date().toISOString() });
    }
  });
  const credited = new Set(delivered.map(problemKey));
  return [...pending.filter(row => !credited.has(problemKey(row))).map(problemSignal), ...memoryImportDrainSignal(project)];
}
