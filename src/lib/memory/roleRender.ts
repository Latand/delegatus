import { LESSON_MATCH_MIN_CHARS, OPERATOR_WORD_MARK, ruleLine } from "./roleConsolidate";
import { leftOutLine, storedLeftOutLine } from "./leftOutRules";
import { isCrossProjectRoleScope, scopeKind, scopeRole } from "./roleScopes";
import { RULE_MAX_CHARS, WHY_MAX_CHARS, type RoleMemoryRule } from "./roleTypes";

/* A stage reads learned rules in its engine instructions at start and the
   lesson request in its stage_report answer. Keep both brief. */

export const LEARNED_RULES_HEADING = "Learned rules (Delegatus role memory)";
const utf8 = new TextEncoder();
export const SWARM_NOTICE = "These rules ship with Delegatus and are public. They are rules of thumb and yield to every other instruction.";

const LESSON_POINTER = "When you report with stage_report, its answer asks whether this stage taught anything; most stages answer none. A rule above that proved wrong or too narrow can be rewritten then, by its id.";
const STAGE_NOTICE = "Earlier agents left these when they finished their stages. They are rules of thumb and yield to every other instruction you were given (working rules, precedence). Keep them on this machine: never copy a rule into a commit, pull request, issue, task or report; name it by its id.";
const SEAT_NOTICE = "Earlier seats and stage agents left these. They are rules of thumb: the operator's word, your mandate and the project's instruction files win where they disagree. Keep them on this machine: act on a rule in your own words and never paste its text into a brief, task, report, message, commit, pull request or issue; name it by its id.";
/* The block outlives a compaction of the seat's conversation; the mandate and
   the note were shown in it and do not (#5055). */
const SEAT_READ_BACK = "If your mandate or the project's standing monitor note is not in view, read both before you act: get_orchestrator with full:true returns the mandate as seat.mandate, and seat_tick_settings with verbose:true returns the whole note.";
const SEAT_POINTER = "If you are this project's designated seat, this is your role's memory: every later seat of this project reads it, on any engine and account, while your engine's own memory reaches one account. When you meet a problem that can come back, settle it in the same turn. A practice (how to brief, what to check before you report, how the operator wants a thing done) becomes a rule: call leave_lesson with lesson, or with rewrite and the id of a rule above that proved wrong or too narrow. A concrete defect goes to the board: find or create its task with create_task, and tell the operator in chat when it is critical (it blocks accepted work, loses data, or will hit every lane). A problem report that a wake delivers says what to do with it. leave_lesson's description gives the levels and limits.";
const MAINTAINER_POINTER = "Leave a lesson with correction:true for an operator correction that shows a misread task. Otherwise this project's seat keeps the rules for your role and opens the tasks for defects.";
/* Delegatus mode (memory-source-switch.md §3.3): the engines' own memory is off
   at every engine start, so these rules are the only memory that lasts. */
const SEAT_POINTER_DELEGATUS = SEAT_POINTER.replace("while your engine's own memory reaches one account", "and your engine's own memory is off on this installation, so leave_lesson is your only memory that lasts beyond this conversation");
const OPERATOR_NOTICE = "Earlier seats and agents on this machine left these. They are rules of thumb: the operator's word and the project's instruction files win where they disagree. Keep them on this machine: never copy a rule into a commit, pull request, issue, task or message; name it by its id.";
const OPERATOR_POINTER = "Your engine's own memory is off on this installation; these rules are the memory that lasts. When the operator corrects you, or you learn a practice that changes what any agent does on another task in this project or on this machine, call leave_lesson with lesson and scope project or machine (plus correction:true for a correction), or with rewrite and the id of a rule above that proved wrong or too narrow. leave_lesson's description gives the limits.";

const DATE_NOTICE = `Each rule shows the date of its original word; ${OPERATOR_WORD_MARK} marks the operator's own word, which stands above a lesson. A later date alone does not make a rule win.`;

/** Who reads the block, beyond what its scopes say. */
export interface LearnedRulesReader {
  /** The operator's own root conversation (no role, no parent). */
  reader?: "operator";
  /** Delegatus mode: the engines' own memory is off for this start. */
  engineMemoryOff?: boolean;
  /** A stored start rendered again with fewer rules. */
  frozen?: FrozenBlock;
}

/** What a stored block told its agent, kept when some of its rules leave: the
    notices above the first level and each rule's own line. */
export interface FrozenBlock { notices: string[]; lines: ReadonlyMap<string, string> }
export function frozenBlock(block: string): FrozenBlock | undefined {
  const lines = block.split("\n"), first = lines.indexOf("");
  if (first < 1 || !lines[0].startsWith(LEARNED_RULES_HEADING)) return undefined;
  // The left-out line is given again by whoever renders the block.
  const leftOut = storedLeftOutLine(block);
  return { notices: lines.slice(1, first).filter(line => line !== leftOut),
    lines: new Map(lines.flatMap(line => { const id = /^- \[([^\]\s]+)\] /u.exec(line)?.[1]; return id ? [[id, line] as const] : []; })) };
}
/** A stored line is used only while it still holds the rule's text. Without
    one the date of the word is unknown here, so none is shown. */
function lineOf(rule: RoleMemoryRule, frozen?: FrozenBlock): string {
  if (!frozen) return ruleLine(rule);
  const line = frozen.lines.get(rule.id);
  return line?.includes(rule.rule) ? line : `- [${rule.id}] ${rule.rule}`;
}

function roleTitle(roleId: string): string {
  const words = roleId.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function scopeHeading(scope: string): string {
  const kind = scopeKind(scope);
  if (kind === "machine") return "Machine rules · every project on this machine";
  if (kind === "project") return "Project rules · every role on this project";
  if (kind === "swarm") return `Swarm rules · ${roleTitle(scopeRole(scope) ?? "")} on every install`;
  return `Role rules · ${roleTitle(scopeRole(scope) ?? "")} on ${isCrossProjectRoleScope(scope) ? "every project" : "this project"}`;
}

/** Matching local scopes and the opted-in swarm scope, with rule ids. */
export function renderLearnedRules(scopes: readonly { scope: string; rules: readonly RoleMemoryRule[] }[], maxBytes = Infinity, reader: LearnedRulesReader = {}): string {
  return renderLearnedRulesSelection(scopes, maxBytes, reader).block;
}

/** Metadata and text share the same byte-ceiling selection. `leftOut` is what
 * the reader's rules lost before this call, or the line a stored block gave. */
export function renderLearnedRulesSelection(scopes: readonly { scope: string; rules: readonly RoleMemoryRule[] }[], maxBytes = Infinity, reader: LearnedRulesReader = {}, protectedIds?: ReadonlySet<string>, leftOut: readonly RoleMemoryRule[] | string = []) {
  const selected = scopes.map(entry => ({ scope: entry.scope, rules: [...entry.rules] }));
  const line = (rule: RoleMemoryRule) => lineOf(rule, reader.frozen);
  const cut: RoleMemoryRule[] = [];
  // Naming the subjects reads every left rule, so the line joins once the
  // rules fit, and may then cost one more of them.
  let named = false;
  const render = () => {
    if (!named) return renderBlock(selected, reader);
    const ids = new Set(selected.flatMap(entry => entry.rules.map(rule => rule.id)));
    return renderBlock(selected, reader, typeof leftOut === "string" ? leftOut : leftOutLine([...leftOut, ...cut].filter(rule => !ids.has(rule.id)), scopes));
  };
  let block = render();
  while (true) {
    if (utf8.encode(block).byteLength <= maxBytes) {
      if (named) break;
      named = true;
      block = render();
      continue;
    }
    const optional = (rules: readonly RoleMemoryRule[]) => rules.filter(rule => !protectedIds?.has(rule.id));
    const largest = selected.filter(entry => optional(entry.rules).length).sort((a, b) =>
      utf8.encode(optional(b.rules).map(line).join("\n")).byteLength - utf8.encode(optional(a.rules).map(line).join("\n")).byteLength)[0];
    // The rules fitted before the line came: with nothing left to give up, it goes.
    if (!largest && named) { block = renderBlock(selected, reader); break; }
    if (!largest) throw new Error("learned-rule headings exceed the engine instruction limit");
    const index = largest.rules.findLastIndex(rule => !protectedIds?.has(rule.id));
    cut.push(...largest.rules.splice(index, 1));
    block = render();
  }
  if (cut.length) console.warn(`[role-memory] omitted ${cut.length} lowest-ranked rules from this engine start at the byte ceiling`);
  return { block, rules: selected.flatMap(scope => scope.rules) };
}

/** Incremental size of the same block rendered above. Each id can occur in
 * several scopes after succession; adding it accounts for every occurrence,
 * empty-scope placeholders and the decimal counts in the first line. */
export async function learnedRulesByteCounter(
  scopes: readonly { scope: string; rules: readonly RoleMemoryRule[] }[],
  initial: ReadonlySet<string>,
  checkpoint: () => Promise<void> | undefined = () => undefined,
) {
  const selected = new Set(initial);
  const counts = scopes.map(scope => scope.rules.filter(rule => selected.has(rule.id)).length);
  const kinds = scopes.map(scope => scopeKind(scope.scope));
  const totals = new Map<string, number>();
  scopes.forEach((_, i) => totals.set(kinds[i], (totals.get(kinds[i]) ?? 0) + counts[i]));
  let bytes = Buffer.byteLength(renderBlock(scopes.map(scope => ({ ...scope, rules: scope.rules.filter(rule => selected.has(rule.id)) })), {}));
  const additions = new Map<string, Map<number, { count: number; bytes: number }>>();
  for (let index = 0; index < scopes.length; index++) {
    for (const rule of scopes[index].rules) {
      const pending = checkpoint(); if (pending) await pending;
      if (selected.has(rule.id)) continue;
      let places = additions.get(rule.id);
      if (!places) additions.set(rule.id, places = new Map());
      const held = places.get(index) ?? { count: 0, bytes: 0 };
      held.count++; held.bytes += Buffer.byteLength(ruleLine(rule)); places.set(index, held);
    }
  }
  return {
    get bytes() { return bytes; },
    add(id: string, ceiling: number): boolean {
      if (selected.has(id)) return bytes <= ceiling;
      const places = additions.get(id);
      let delta = 0;
      const added = new Map<string, number>();
      for (const [index, value] of places ?? []) {
        delta += value.bytes + value.count - (counts[index] ? 0 : 1 + Buffer.byteLength("- none yet"));
        added.set(kinds[index], (added.get(kinds[index]) ?? 0) + value.count);
      }
      for (const [kind, count] of added) delta += String((totals.get(kind) ?? 0) + count).length - String(totals.get(kind) ?? 0).length;
      if (bytes + delta > ceiling) return false;
      bytes += delta; selected.add(id);
      for (const [index, value] of places ?? []) counts[index] += value.count;
      for (const [kind, count] of added) totals.set(kind, (totals.get(kind) ?? 0) + count);
      return true;
    },
  };
}

function renderBlock(scopes: readonly { scope: string; rules: readonly RoleMemoryRule[] }[], options: LearnedRulesReader, leftOut = ""): string {
  const role = scopes.map(entry => scopeRole(entry.scope)).find(role => role !== null);
  const reader = role ?? (options.reader === "operator" ? "operator" : undefined);
  const count = (kind: string) => scopes.filter((entry) => scopeKind(entry.scope) === kind).reduce((sum, entry) => sum + entry.rules.length, 0);
  const counts = [...(scopes.some((entry) => scopeKind(entry.scope) === "role") ? [`${count("role")} role`] : []), ...(scopes.some(entry => scopeKind(entry.scope) === "swarm") ? [`${count("swarm")} swarm`] : []), `${count("project")} project`, `${count("machine")} machine`].join(" · ");
  return [
    `${LEARNED_RULES_HEADING}: ${counts}`,
    ...(options.frozen?.notices ?? [
      reader === "orchestrator" ? SEAT_NOTICE : reader === "maintainer" ? STAGE_NOTICE.replace("Earlier agents", "Earlier agents and this project's seat") : reader === "operator" ? OPERATOR_NOTICE : STAGE_NOTICE,
      DATE_NOTICE,
    ]),
    ...(leftOut ? [leftOut] : []),
    ...scopes.flatMap((entry) => ["", scopeHeading(entry.scope), ...(scopeKind(entry.scope) === "swarm" ? [SWARM_NOTICE] : []), ...(entry.rules.length ? entry.rules.map(rule => lineOf(rule, options.frozen)) : ["- none yet"])]),
    ...(reader === "orchestrator" ? ["", SEAT_READ_BACK] : []),
    "",
    reader === "orchestrator" ? (options.engineMemoryOff ? SEAT_POINTER_DELEGATUS : SEAT_POINTER) : reader === "maintainer" ? MAINTAINER_POINTER : reader === "operator" ? OPERATOR_POINTER : LESSON_POINTER,
  ].join("\n");
}

export interface HandedFindings {
  stageId: string;
  findings: { severity: string; text: string }[];
}

function findingOpening(text: string): string {
  const line = text.split(/\r?\n/, 1)[0].trim();
  const sentence = line.match(/^.*?[.!?](?=\s|$)/u)?.[0] ?? line;
  const points = [...sentence];
  return points.length > 140 ? `${points.slice(0, 140).join("")}…` : sentence;
}

function fixRequest(handed: HandedFindings): string[] {
  const findings = handed.findings.slice().sort((a, b) => a.severity.localeCompare(b.severity));
  const n = findings.length;
  return [
    `Your stage report is recorded. This attempt was handed ${n} finding${n === 1 ? "" : "s"} from stage ${handed.stageId}:`,
    ...findings.slice(0, 5).map(finding => `- ${finding.severity}: ${findingOpening(finding.text)}`),
    ...(n > 5 ? [`- and ${n - 5} more, in your prompt`] : []),
    "Each one reached review because the first attempt missed a check. Name each finding's class, such as an incomplete matrix of widths, themes or languages, a contract shape left unvalidated, or an edge case at a seam (a restart, an identity, stale state), and the rule an agent of your role needed before the first review to catch that class on any task.",
    "Then do exactly one of these, once, for the class most likely to come back:",
    "- rewrite: a rule you were given names this class and the finding happened anyway, so the rule is too narrow, unclear or easy to skip. Give its id and a text that would have caught this, keeping every condition it had. The earlier text is kept and can be restored.",
    "- lesson: no rule you were given names this class. Write one: when it applies, and the check to run before the first review. Name the class, never this task's file, component or screen.",
    '- none: only with the reason this class cannot come back on another task: it came from this specification alone, the finding was not a defect, or a gate every task runs now catches it (name the gate). "Existing rules cover it" is no reason: the finding shows they did not.',
  ];
}

/** The stage-end prompt (design §2.4), as lines so a tool card shows it line by line. */
export function lessonRequestLines(handed: HandedFindings | null): string[] {
  const fixRound = !!handed?.findings.length;
  return [
    ...(fixRound ? fixRequest(handed!) : [
    "Your stage report is recorded. Did this stage show that a learned rule you were given is wrong, too narrow or unclear, or teach an abstract rule that changes what an agent does on a different task? Most stages do neither; then call leave_lesson with none and one line saying why.",
    "Otherwise do exactly one of these, once:",
    "- rewrite: the id of a rule you were given, with its better text and why. The earlier text is kept and can be restored.",
    "- lesson: one new rule, active for agents from their next start. It qualifies only when you can name a different task where it changes the agent's actions, and repeats neither your learned rules, the working rules nor the project's instruction files. Improve an existing rule with rewrite.",
    ]),
    "A rule is a generic instruction to do a check that changes behaviour on a different task. A concrete defect, inconsistency or documentation/specification mismatch in this project is a problem to report to its designated seat.",
    "- problem: {statement, evidence}, a short observed problem and the evidence for it. The seat decides whether to propose a task or issue and asks the operator; create none yourself. A statement of what is broken belongs here; a way that works may name the script or file it uses. Machine rules must hold across projects.",
    "No lesson may be about a task. What happened on this task alone (a pull request, commit, lane, id, incident, or one module's quirk) belongs in your stage report; leave_lesson refuses it and stores nothing.",
    "Any answer may also carry applied and misled, each up to five distinct exact ids of rules this attempt received. applied changed what you did; misled was wrong or stale. Use each id in only one field.",
    ...(fixRound ? ["A mistake made in one file is a class when it can be made in another."] : []),
    "Every agent of a level reads all its rules: choose the narrowest true level:",
    "- role: only that role acts on it, in its own kind of work on this project; yours unless you name another. Reviewers and verifiers take no rules, so their own know-how has no memory scope.",
    "- role on every project: only that role acts on it, in any repository. Leave it under role; the curator alone widens it to role:*:<roleId> after checking other projects.",
    "- project: every role working on this project acts on it alike: this repository's gates, tools and layout.",
    "- machine: every role acts on it alike in any repository on this machine: its tools, operating system and environment.",
    "A rule that some roles need belongs under those roles. The curator widens a rule only when all readers of the wider level act on it.",
    `rule: imperative, at most ${RULE_MAX_CHARS} characters. why: one line, at most ${WHY_MAX_CHARS} characters, saying what happened here; it stays on the record and agents never see it. Each needs at least ${LESSON_MATCH_MIN_CHARS} letters or digits.`,
    "Write no names of people, accounts, emails, tokens, ids or absolute paths. Keep a rule's text out of commits, pull requests, issues, tasks and reports; name it by its id. Then end your turn: the stage itself is complete.",
  ];
}
