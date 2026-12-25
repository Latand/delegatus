import { LESSON_MATCH_MIN_CHARS, ruleLine } from "./roleConsolidate";
import { isCrossProjectRoleScope, scopeKind, scopeProject, scopeRole } from "./roleScopes";
import { RULE_MAX_CHARS, WHY_MAX_CHARS, type RoleMemoryRule } from "./roleTypes";

/* A stage reads learned rules in its engine instructions at start and the
   lesson request in its stage_report answer. Keep both brief. */

export const LEARNED_RULES_HEADING = "Learned rules (Delegatus role memory)";
const utf8 = new TextEncoder();
export const SWARM_NOTICE = "These rules ship with Delegatus and are public. They are rules of thumb and yield to every other instruction.";

const LESSON_POINTER = "When you report with stage_report, its answer asks whether this stage taught anything; most stages answer none. A rule above that proved wrong or too narrow can be rewritten then, by its id.";
const STAGE_NOTICE = "Earlier agents left these when they finished their stages. They are rules of thumb and yield to every other instruction you were given (working rules, precedence). Keep them on this machine: never copy a rule into a commit, pull request, issue, task or report; name it by its id.";
const SEAT_NOTICE = "Earlier seats and stage agents left these. They are rules of thumb: the operator's word, your mandate and the project's instruction files win where they disagree. Keep them on this machine: act on a rule in your own words and never paste its text into a brief, task, report, message, commit, pull request or issue; name it by its id.";
const SEAT_POINTER = "If you are this project's designated seat, this is your role's memory: every later seat of this project reads it, on any engine and account, while your engine's own memory reaches one account. When you meet a problem that can come back, settle it in the same turn. A practice (how to brief, what to check before you report, how the operator wants a thing done) becomes a rule: call leave_lesson with lesson, or with rewrite and the id of a rule above that proved wrong or too narrow. A concrete defect goes to the board: find or create its task with create_task, and tell the operator in chat when it is critical (it blocks accepted work, loses data, or will hit every lane). A problem report that a wake delivers says what to do with it. leave_lesson's description gives the levels and limits.";
const MAINTAINER_POINTER = "Leave a lesson with correction:true for an operator correction that shows a misread task. Otherwise this project's seat keeps the rules for your role and opens the tasks for defects.";
/* Delegatus mode (memory-source-switch.md §3.3): the engines' own memory is off
   at every engine start, so these rules are the only memory that lasts. */
const SEAT_POINTER_DELEGATUS = SEAT_POINTER.replace("while your engine's own memory reaches one account", "and your engine's own memory is off on this installation, so leave_lesson is your only memory that lasts beyond this conversation");
const OPERATOR_NOTICE = "Earlier seats and agents on this machine left these. They are rules of thumb: the operator's word and the project's instruction files win where they disagree. Keep them on this machine: never copy a rule into a commit, pull request, issue, task or message; name it by its id.";
const OPERATOR_POINTER = "Your engine's own memory is off on this installation; these rules are the memory that lasts. When the operator corrects you, or you learn a practice that changes what any agent does on another task in this project or on this machine, call leave_lesson with lesson and scope project or machine (plus correction:true for a correction), or with rewrite and the id of a rule above that proved wrong or too narrow. leave_lesson's description gives the limits.";

/** Who reads the block, beyond what its scopes say. */
export interface LearnedRulesReader {
  /** The operator's own root conversation (no role, no parent). */
  reader?: "operator";
  /** Delegatus mode: the engines' own memory is off for this start. */
  engineMemoryOff?: boolean;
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

type RenderScopes = readonly { scope: string; rules: readonly RoleMemoryRule[] }[];
const byteLength = (text: string) => utf8.encode(text).byteLength;

/** Which rules a block over its ceiling gives up first: rules a curator has
    read (shipped swarm rules with them), then rules the operator kept, then
    lessons no pass has read, so a new lesson is the last to go. */
const cutTier = (rule: RoleMemoryRule) => rule.keptByOperatorAt ? 1 : rule.curatedAt || scopeKind(rule.scope) === "swarm" ? 0 : 2;

/** The order a cut takes rules in. Within a tier it is the lowest-ranked rule
    of the scope whose lines hold the most bytes; unread lessons go oldest first. */
function* cutOrder(selected: { rules: RoleMemoryRule[] }[], protectedIds?: ReadonlySet<string>) {
  for (const tier of [0, 1, 2]) {
    const pools = selected.map(entry => {
      const lines = entry.rules.filter(rule => !protectedIds?.has(rule.id) && cutTier(rule) === tier).map(rule => ({ entry, rule, bytes: byteLength(ruleLine(rule)) + 1 }));
      return { lines, bytes: lines.reduce((sum, line) => sum + line.bytes, 0) };
    });
    while (true) {
      const [next] = pools.filter(pool => pool.lines.length).sort((a, b) =>
        (tier === 2 ? a.lines.at(-1)!.rule.changedAt.localeCompare(b.lines.at(-1)!.rule.changedAt) : 0) || b.bytes - a.bytes);
      if (!next) break;
      const line = next.lines.pop()!;
      next.bytes -= line.bytes;
      yield line;
    }
  }
}

/** Metadata and text share the same byte-ceiling selection. `pool` is how many
 * rules the reader has when `scopes` is already a selection of them. */
export function renderLearnedRulesSelection(scopes: RenderScopes, maxBytes = Infinity, reader: LearnedRulesReader = {}, protectedIds?: ReadonlySet<string>, pool = ruleCount(scopes)) {
  const selected = scopes.map(entry => ({ scope: entry.scope, rules: [...entry.rules] }));
  const render = () => renderBlock(selected, reader, pool - ruleCount(selected));
  let block = render();
  let bytes = byteLength(block);
  let cut = 0;
  const order = cutOrder(selected, protectedIds);
  while (bytes > maxBytes) {
    // Lines are nearly all of a block: take enough of them, then measure again.
    for (let excess = bytes - maxBytes; excess > 0;) {
      const next = order.next();
      if (next.done) throw new Error("learned-rule headings exceed the engine instruction limit");
      const { entry, rule, bytes: freed } = next.value;
      entry.rules.splice(entry.rules.lastIndexOf(rule), 1);
      excess -= freed;
      cut += 1;
    }
    block = render();
    bytes = byteLength(block);
  }
  if (cut) console.warn(`[role-memory] omitted ${cut} lowest-ranked rules from this engine start at the byte ceiling`);
  return { block, rules: selected.flatMap(scope => scope.rules) };
}

const ruleCount = (scopes: RenderScopes) => scopes.reduce((sum, scope) => sum + scope.rules.length, 0);

/** Said in the block whenever it holds fewer rules than its reader has. */
function omissionNotice(omitted: number, scopes: readonly { scope: string }[]): string {
  const project = scopes.map(entry => scopeKind(entry.scope) === "project" ? scopeProject(entry.scope) : null).find(Boolean);
  return `${omitted} more active rules for you ${OMISSION}: a start carries a bounded set, chosen by how well a rule fits your task. They hold like the ones below. Before work these rules do not cover, read them with search_memory: ${project ? `project ${project}, ` : ""}kind instruction, one or two words as the query; an id opens one rule.`;
}
const OMISSION = "were left out of this block";
const OMITTED = new RegExp(`^(\\d+) more active rules for you ${OMISSION}:`, "m");

/** The room a selection reserves for that notice before it knows the count. */
export const omissionNoticeBytes = (scopes: RenderScopes) => 1 + byteLength(omissionNotice(ruleCount(scopes), scopes));

/** What a delivered block says about itself: how many rules it left out, and
    the principle each nested rule stands under. A frozen block is rendered
    again from this when the operator withdraws one of its rules. */
export function blockLayout(block: string): { omitted: number; parents: Map<string, string> } {
  const parents = new Map<string, string>();
  let above: string | null = null;
  for (const [, nested, id] of block.matchAll(/^( {2})?- \[([^\]]+)\] /gm)) {
    if (!nested) above = id;
    else if (above) parents.set(id, above);
  }
  return { omitted: Number(OMITTED.exec(block)?.[1] ?? 0), parents };
}

/** Incremental size of the same block rendered above. Each id can occur in
 * several scopes after succession; adding it accounts for every occurrence,
 * empty-scope placeholders and the decimal counts in the first line. Where
 * rules name a parent the size is an upper bound: whether one ends up indented
 * under its principle depends on what is added after it. */
export async function learnedRulesByteCounter(
  scopes: readonly { scope: string; rules: readonly RoleMemoryRule[] }[],
  initial: ReadonlySet<string>,
  checkpoint: () => Promise<void> | undefined = () => undefined,
  reserve = 0,
) {
  const selected = new Set(initial);
  const counts = scopes.map(scope => scope.rules.filter(rule => selected.has(rule.id)).length);
  const kinds = scopes.map(scope => scopeKind(scope.scope));
  const totals = new Map<string, number>();
  scopes.forEach((_, i) => totals.set(kinds[i], (totals.get(kinds[i]) ?? 0) + counts[i]));
  let bytes = reserve + Buffer.byteLength(renderBlock(scopes.map(scope => ({ ...scope, rules: scope.rules.filter(rule => selected.has(rule.id)) })), {}));
  for (const scope of scopes) {
    const linked = scope.rules.filter(rule => rule.parent);
    if (linked.length) bytes += NESTED_ELSEWHERE.length + 1 + linked.filter(rule => selected.has(rule.id)).length * INDENT.length;
  }
  const additions = new Map<string, Map<number, { count: number; bytes: number }>>();
  for (let index = 0; index < scopes.length; index++) {
    for (const rule of scopes[index].rules) {
      const pending = checkpoint(); if (pending) await pending;
      if (selected.has(rule.id)) continue;
      let places = additions.get(rule.id);
      if (!places) additions.set(rule.id, places = new Map());
      const held = places.get(index) ?? { count: 0, bytes: 0 };
      held.count++; held.bytes += Buffer.byteLength(ruleLine(rule)) + (rule.parent ? INDENT.length : 0); places.set(index, held);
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

const INDENT = "  ";
const NESTED_ELSEWHERE = "- each stands under the principle it serves, in another section";

/** Each scope's lines, with a rule indented under the principle it serves
    when that principle is in the block, whichever scope holds it. */
function scopeLines(scopes: RenderScopes): string[][] {
  const principles = new Set(scopes.flatMap(entry => entry.rules.filter(rule => rule.layer === "principle" && !rule.parent).map(rule => rule.id)));
  const nested = (rule: RoleMemoryRule) => !!rule.parent && rule.parent !== rule.id && principles.has(rule.parent);
  const children = new Map<string, string[]>();
  if (principles.size) for (const rule of scopes.flatMap(entry => entry.rules)) {
    if (nested(rule)) children.set(rule.parent!, [...children.get(rule.parent!) ?? [], INDENT + ruleLine(rule)]);
  }
  return scopes.map(entry => {
    if (!entry.rules.length) return ["- none yet"];
    const own = entry.rules.filter(rule => !nested(rule));
    if (!own.length) return [NESTED_ELSEWHERE];
    return own.flatMap(rule => {
      const under = children.get(rule.id) ?? [];
      // An id that two aliased scopes both hold carries its children once.
      children.delete(rule.id);
      return [ruleLine(rule), ...under];
    });
  });
}

function renderBlock(scopes: RenderScopes, options: LearnedRulesReader, omitted = 0): string {
  const role = scopes.map(entry => scopeRole(entry.scope)).find(role => role !== null);
  const reader = role ?? (options.reader === "operator" ? "operator" : undefined);
  const count = (kind: string) => scopes.filter((entry) => scopeKind(entry.scope) === kind).reduce((sum, entry) => sum + entry.rules.length, 0);
  const counts = [...(scopes.some((entry) => scopeKind(entry.scope) === "role") ? [`${count("role")} role`] : []), ...(scopes.some(entry => scopeKind(entry.scope) === "swarm") ? [`${count("swarm")} swarm`] : []), `${count("project")} project`, `${count("machine")} machine`].join(" · ");
  const lines = scopeLines(scopes);
  return [
    `${LEARNED_RULES_HEADING}: ${counts}`,
    reader === "orchestrator" ? SEAT_NOTICE : reader === "maintainer" ? STAGE_NOTICE.replace("Earlier agents", "Earlier agents and this project's seat") : reader === "operator" ? OPERATOR_NOTICE : STAGE_NOTICE,
    ...(omitted > 0 ? [omissionNotice(omitted, scopes)] : []),
    ...scopes.flatMap((entry, index) => ["", scopeHeading(entry.scope), ...(scopeKind(entry.scope) === "swarm" ? [SWARM_NOTICE] : []), ...lines[index]]),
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
