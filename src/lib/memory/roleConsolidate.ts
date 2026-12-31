import { holdsPrinciples, parentReadableFrom } from "./roleScopes";
import { PRINCIPLE_MAX_CHARS, type RoleMemoryRow, type RoleMemoryRule, type RuleLeftReason } from "./roleTypes";

/* Exact duplicates combine without a model. Distinct lessons wait for the
   curator to integrate their conditions. Emergency budget archives are reversible
   and use evidence, never curation status, to choose what leaves. */

// These confirmed form decisions predate server-attributed decision sources.
export const legacyDecisionPairs = [
  { original: "r_49b5c14e3dac4629", copy: "r_8b209055ce36b451" },
  { original: "r_967b1c9920d22cca", copy: "r_914b57ebb286c3ff" },
  { original: "r_6414ea0bb6ed60b4", copy: "r_af4c99a52b16921e" },
] as const;
export const legacyAcceptedRules = legacyDecisionPairs.map(pair => pair.original);
export const legacySeatCopies = legacyDecisionPairs.map(pair => pair.copy);

type RuleLookup = (id: string) => RoleMemoryRow | null | undefined;

/** A reported question protects both endpoints, even when neither has priority. */
export function awaitsOperatorAnswer(rule: RoleMemoryRule, lookup: RuleLookup): boolean {
  return rule.state === "active" && !!rule.conflictsWith?.some(id => {
    const peer = lookup(id);
    return peer?.kind === "rule" && peer.state === "active" && !!(rule.problem || peer.problem);
  });
}

/** Follow live merge edges only. An operator restore severs the source edge. */
export function mergeSurvivor(id: string, lookup: RuleLookup): RoleMemoryRule | undefined {
  const seen = new Set<string>();
  while (!seen.has(id)) {
    seen.add(id);
    const row = lookup(id);
    if (row?.kind !== "rule" || row.versionOf) return;
    if (row.state !== "merged") return row;
    if (!row.mergedInto) return;
    id = row.mergedInto;
  }
}

/** Follow the effective replacement through intervening merges. Read and
 * restore use the same chain. A cycle has no safe endpoint. */
export function replacementChain(id: string, lookup: RuleLookup) {
  const visited = new Set<string>();
  const replaced: RoleMemoryRule[] = [];
  let current = mergeSurvivor(id, lookup);
  while (current?.state === "archived" && current.reason === "contradicted" && current.against) {
    if (visited.has(current.id)) return { replaced, current: undefined };
    visited.add(current.id);
    replaced.push(current);
    current = mergeSurvivor(current.against, lookup);
  }
  return { replaced, current };
}

/** Old curators recorded both endpoints of a merge before they recorded decision ids. */
export function withDecisionAncestry(rule: RoleMemoryRule, lookup: RuleLookup): RoleMemoryRule {
  if (!rule.mergedFrom?.length) return rule;
  const ids = new Set(rule.acceptedDecisionIds);
  const seen = new Set([rule.id]);
  const pending = [rule];
  while (pending.length) {
    const parent = pending.pop()!;
    for (const id of parent.mergedFrom ?? []) {
      if (seen.has(id)) continue;
      const source = lookup(id);
      if (source?.kind !== "rule" || source.versionOf || source.state !== "merged" || source.mergedInto !== parent.id) continue;
      seen.add(id);
      if (acceptedAtSource(source)) ids.add(id);
      for (const decision of source.acceptedDecisionIds ?? []) ids.add(decision);
      pending.push(source);
    }
  }
  return ids.size > (rule.acceptedDecisionIds?.length ?? 0) ? { ...rule, acceptedDecisionIds: [...ids] } : rule;
}

/** The rule itself came from the operator: a form answer, a message whose
    wording no agent has changed since, or their quoted or typed word.
    `operatorSourceSql` in roleViewSource.ts reads the same from stored rows. */
function acceptedAtSource(rule: RoleMemoryRule): boolean {
  return rule.source.origin === "decision" && (rule.source.reviewId !== undefined || (rule.wordingRevision ?? rule.revisedBy)?.by !== "agent")
    || !!rule.operatorWord || legacyAcceptedRules.some(id => id === rule.id);
}

export function operatorAccepted(rule: RoleMemoryRule): boolean {
  return acceptedAtSource(rule) || !!rule.acceptedDecisionIds?.length;
}

/** The operator's own word: guidance they accepted, returned, quoted or gave
    in a message. An agent's lesson never replaces it. */
export function operatorHeld(rule: RoleMemoryRule): boolean {
  return operatorAccepted(rule) || !!rule.keptByOperatorAt;
}

/** The day of a rule's original word. An edit moves `changedAt` and leaves
    this alone; a split part takes the date of its source. Guidance that
    carries merged operator decisions shows the newest of those words. */
export function wordDate(rule: RoleMemoryRule, lookup: RuleLookup = () => undefined, decisionAt: (id: string, scope: string) => string | undefined = () => undefined): string {
  const own = (row: RoleMemoryRule): string => {
    const seen = new Set<string>();
    for (let current = row; ;) {
      seen.add(current.id);
      const at = current.operatorWord?.at ?? current.wordAt
        ?? (current.source?.origin === "decision" ? decisionAt(current.versionOf ?? current.id, current.scope) : undefined);
      if (at) return at;
      if (current.source?.origin === "import") {
        const written = current.source.occurrences.flatMap(item => item.writtenAt ? [item.writtenAt] : []).sort()[0];
        if (written && written < current.createdAt) return written;
      }
      const source = current.splitFrom && !seen.has(current.splitFrom) ? lookup(current.splitFrom) : undefined;
      if (source?.kind !== "rule") return current.createdAt;
      // An amendment made after the split is the source's, not this part's.
      current = source.operatorWord && current.splitAt && source.operatorWord.at > current.splitAt ? { ...source, operatorWord: undefined } : source;
    }
  };
  const words = (rule.acceptedDecisionIds ?? []).flatMap(id => {
    const source = id === rule.id ? undefined : lookup(id);
    return source?.kind === "rule" ? [own(source)] : [];
  });
  if (!words.length || acceptedAtSource(rule)) words.push(own(rule));
  return words.sort().at(-1)!;
}

/** When the operator last spoke for this rule; undefined for a lesson. Returning
    a rule to the list counts as speaking for it. */
export function operatorWordDate(rule: RoleMemoryRule, lookup?: RuleLookup, decisionAt?: (id: string, scope: string) => string | undefined): string | undefined {
  if (!operatorHeld(rule)) return undefined;
  const at = wordDate(rule, lookup, decisionAt);
  return rule.keptByOperatorAt && rule.keptByOperatorAt > at ? rule.keptByOperatorAt : at;
}

export const ruleExpired = (rule: Pick<RoleMemoryRule, "expiresAt">, now: string): boolean =>
  rule.expiresAt !== undefined && Date.parse(rule.expiresAt) <= Date.parse(now);

/** Which of `ids` this rule may keep out, each followed to the rule it merged
    into. A rule that has become the operator's word is held back only by
    another word of theirs, whatever was recorded while it was a lesson. */
function keptOut(rule: RoleMemoryRule, ids: readonly string[], lookup: RuleLookup): string[] {
  const theirs = (row: RoleMemoryRule) => operatorHeld(withDecisionAncestry(row, lookup));
  return ids.flatMap(id => {
    const row = mergeSurvivor(id, lookup);
    return row && theirs(row) && !theirs(rule) ? [] : [row?.id ?? id];
  });
}

/** The rules an active one keeps out of a start: the standing rules a
    temporary one covers until its end, and the looser operator rule a stricter
    one holds back until the operator answers. */
export function heldBack(rule: RoleMemoryRule, now: string, lookup: RuleLookup): string[] {
  return ruleExpired(rule, now) ? [] : keptOut(rule, [...(rule.expiresAt ? rule.covers ?? [] : []), ...(rule.holdsOver ?? [])], lookup);
}

/** The active rules a new exception over `older` stands in for. An unexpired
    exception hands on what it covers; otherwise the standing rule would return
    beside the exception that took over. */
export function coveredThrough(older: RoleMemoryRule, now: string, lookup: RuleLookup): RoleMemoryRule[] {
  const found = [older];
  for (const rule of found) {
    if (!rule.expiresAt || ruleExpired(rule, now)) continue;
    for (const id of keptOut(rule, rule.covers ?? [], lookup)) {
      const row = mergeSurvivor(id, lookup);
      if (row?.state === "active" && !ruleExpired(row, now) && !found.some(item => item.id === row.id)) found.push(row);
    }
  }
  return found;
}

/** The active rules an agent is given now. A rule that ended is out, and so is
    one another rule holds back. Every row stays active, so a standing rule
    returns by itself. */
export function rulesInForce<T extends RoleMemoryRule>(rules: readonly T[], now: string, lookup: RuleLookup): T[] {
  const live = rules.filter(rule => !ruleExpired(rule, now));
  const covered = new Set(live.flatMap(rule => heldBack(rule, now, lookup)));
  return covered.size ? live.filter(rule => !covered.has(rule.id)) : live;
}

/** The rule with its recorded conflict against `id` removed; the report to the
    seat goes with the last of them. */
export function withoutConflict(rule: RoleMemoryRule, id: string): RoleMemoryRule {
  if (!rule.conflictsWith?.includes(id)) return rule;
  const next = { ...rule, conflictsWith: rule.conflictsWith.filter(item => item !== id), holdsOver: rule.holdsOver?.filter(item => item !== id) };
  if (!next.holdsOver?.length) delete next.holdsOver;
  if (next.conflictsWith.length) return next;
  const { conflictsWith, problem, problemEpisode, problemDeliveredAt, ...settled } = next;
  void conflictsWith; void problem; void problemEpisode; void problemDeliveredAt;
  return settled;
}

/** Whether `from` keeps `id` out, directly or through another exception. */
export function coversReach(from: RoleMemoryRule, id: string, lookup: RuleLookup): boolean {
  const held = (rule: RoleMemoryRule) => [...(rule.covers ?? []), ...(rule.holdsOver ?? [])];
  const seen = new Set<string>(), pending = held(from);
  while (pending.length) {
    const next = pending.pop()!;
    if (next === id) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    const row = mergeSurvivor(next, lookup);
    if (row?.id === id) return true;
    if (row) pending.push(...held(row));
  }
  return false;
}

/** Keep the survivor's own author. Each retained id points to the original
 * row, which keeps the evidence even after subsequent merges. */
export function mergedDecisionProvenance(into: RoleMemoryRule, from: readonly RoleMemoryRule[]): Pick<RoleMemoryRule, "acceptedDecisionIds"> {
  const ids = new Set(into.acceptedDecisionIds);
  for (const row of from) {
    if (acceptedAtSource(row)) ids.add(row.id);
    for (const id of row.acceptedDecisionIds ?? []) ids.add(id);
  }
  return ids.size ? { acceptedDecisionIds: [...ids] } : {};
}

export function codePoints(text: string): number {
  return [...text].length;
}

/** The rule archived for `reason` at `at`, with the departure appended to its log. */
export function archivedRule(rule: RoleMemoryRule, at: string, reason: RuleLeftReason, curated = !!rule.curatedAt): RoleMemoryRule {
  return { ...rule, state: "archived", reason, changedAt: at, departures: [...rule.departures ?? [], { at, reason, curated }] };
}

/** Marks the operator's own word after the date of a delivered rule. */
export const OPERATOR_WORD_MARK = "*";

/** A rule as an agent reads it: id, day of the original word, text and, for a
    temporary rule, its end. The caller supplies a resolved `wordAt`. */
export function ruleLine(rule: Pick<RoleMemoryRule, "id" | "rule"> & Partial<RoleMemoryRule>): string {
  const words = [rule.operatorWord?.at, rule.wordAt].filter((at): at is string => !!at).sort();
  const day = (words.at(-1) ?? rule.createdAt)?.slice(0, 10);
  const mark = rule.source && operatorHeld(rule as RoleMemoryRule) ? OPERATOR_WORD_MARK : "";
  return `- [${rule.id}] ${day && /^\d{4}-\d{2}-\d{2}$/u.test(day) ? `${day.replaceAll("-", "")}${mark} ` : ""}${rule.rule}${rule.expiresAt ? ` (until ${rule.expiresAt.slice(0, 16)}Z)` : ""}`;
}

/** A rule that starts carry whatever the task: layered as a principle, stored
    where no project owns it, and still one short sentence. Checked on read, so
    a move or an operator rewrite cannot leave a long rule always delivered. */
export function isPrinciple(rule: Pick<RoleMemoryRule, "layer" | "scope" | "rule">): boolean {
  return rule.layer === "principle" && holdsPrinciples(rule.scope) && codePoints(rule.rule) <= PRINCIPLE_MAX_CHARS;
}

/** A link survives only while every reader of the child can read its principle. */
export function isRuleParent(row: RoleMemoryRow | null | undefined, child: Pick<RoleMemoryRule, "id" | "scope">): boolean {
  return row?.kind === "rule" && !row.versionOf && row.state === "active"
    && row.id !== child.id && isPrinciple(row) && parentReadableFrom(row.scope, child.scope);
}

/** The size of a scope as stored: ids and texts, in code points. The date a
    start adds is counted against what one start may carry, so it never makes
    a stored rule leave. */
export function scopeChars(rules: readonly Pick<RoleMemoryRule, "id" | "rule" | "why">[]): number {
  return codePoints(rules.map(rule => `- [${rule.id}] ${rule.rule}`).join("\n"));
}

/** The text two rules are compared by: lower case, each word and each symbol
    one token whatever the spacing around it, a closing full stop dropped. */
function canonical(text: string): string {
  const tokens = text.normalize("NFKC").toLocaleLowerCase().match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? [];
  while (tokens.length && /^[.!。]$/u.test(tokens.at(-1)!)) tokens.pop();
  return tokens.join(" ");
}

/** Two rules are one rule only when they say the same words and symbols in the same order. */
export function sameRule(a: string, b: string): boolean {
  return canonical(a) === canonical(b);
}

/** Equal text is one rule only while it ends at the same time: merging a
    temporary rule into a standing one would make it permanent or end both. */
export function duplicateRule(a: Pick<RoleMemoryRule, "rule" | "expiresAt">, b: Pick<RoleMemoryRule, "rule" | "expiresAt">): boolean {
  return a.expiresAt === b.expiresAt && sameRule(a.rule, b.rule);
}

const commonWords = new Set("the and for with from this that before after when then into every only its any are not all one each has was have than your use".split(" "));
/** The active rules that share the most telling words with a new one, closest
    first. Words found in few rules weigh more; a rule sharing none is left out. */
export function closestRules<T extends Pick<RoleMemoryRule, "id" | "rule">>(text: string, rules: readonly T[], limit = 3): T[] {
  const words = (value: string) => new Set((value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(word => !commonWords.has(word)));
  const wanted = words(text);
  const documents = rules.map(rule => ({ rule, words: words(rule.rule) }));
  const weight = new Map([...wanted].map(word => [word, Math.log(1 + rules.length / (1 + documents.filter(item => item.words.has(word)).length)) + 0.1]));
  return documents.map(item => ({ rule: item.rule, score: [...wanted].reduce((sum, word) => sum + (item.words.has(word) ? weight.get(word)! : 0), 0) / Math.sqrt(item.words.size || 1) }))
    .filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.rule.id.localeCompare(b.rule.id)).slice(0, limit).map(item => item.rule);
}

export interface AppendOutcome {
  /** The scope's active rules after the append, in stored order. */
  active: RoleMemoryRule[];
  /** Records whose state changed, the incoming one included when it merged into an older rule. */
  changed: RoleMemoryRule[];
  added: string[];
  merged: { from: string; into: string }[];
  archived: string[];
}

export function leavingOrder(rules: readonly RoleMemoryRule[]): RoleMemoryRule[] {
  return [
    ...rules.filter(rule => !rule.curatedAt && !rule.keptByOperatorAt),
    ...rules.filter(rule => rule.curatedAt && !rule.keptByOperatorAt),
    ...rules.filter(rule => rule.keptByOperatorAt),
  ];
}

/** A correction changed after its last curation still waits for the curator,
    so the budget cannot archive it before that review. */
export function pendingCorrection(rule: RoleMemoryRule): boolean {
  return !!rule.operatorCorrection && (!rule.curatedAt || (rule.correctionAt ?? rule.changedAt) > rule.curatedAt);
}

export interface RetentionPolicy {
  canCurate: boolean;
  evidence: (rules: readonly RoleMemoryRule[]) => ReadonlyMap<string, { tasks: number; applied: number; lastAppliedAt?: string }>;
  /** Active rules of other scopes that hold a rule back: an exception can move. */
  holders?: () => readonly RoleMemoryRule[];
}

/** Only unavailable curation permits emergency eviction beyond 125% of target.
    Pending operator corrections stay active until the curator reviews them. A
    rule another one holds back has to be here when that ends, so it stays; a
    rule past its own end is delivered to nobody and leaves first. */
export function retainRules(rules: readonly RoleMemoryRule[], at: string, protectedIds: ReadonlySet<string>, bound: number, policy?: RetentionPolicy, lookup: RuleLookup = () => undefined): Pick<AppendOutcome, "active" | "changed" | "archived"> {
  const active = leavingOrder(rules);
  const changed: RoleMemoryRule[] = [];
  const archived: string[] = [];
  const ceiling = bound * 1.25;
  if (scopeChars(active) <= ceiling || policy?.canCurate) return { active, changed, archived };
  const evidence = policy?.evidence(active);
  const newest = active.reduce((latest, rule) => rule.createdAt > latest.createdAt
    || rule.createdAt === latest.createdAt && rule.id > latest.id ? rule : latest, active[0]);
  const held = new Set([...active, ...(policy?.holders?.() ?? [])].flatMap(rule => heldBack(rule, at, lookup)));
  const candidates = active.filter(rule => !protectedIds.has(rule.id) && !held.has(rule.id)
    && (ruleExpired(rule, at) || rule.id !== newest?.id && !operatorHeld(rule) && !pendingCorrection(rule))).sort((a, b) => {
    const left = evidence?.get(a.id), right = evidence?.get(b.id);
    return Number(ruleExpired(b, at)) - Number(ruleExpired(a, at))
      || (left?.tasks ?? 0) - (right?.tasks ?? 0)
      || (left?.applied ?? 0) - (right?.applied ?? 0)
      || (left?.lastAppliedAt ?? a.createdAt).localeCompare(right?.lastAppliedAt ?? b.createdAt) || a.id.localeCompare(b.id);
  });
  while (active.length > 1 && scopeChars(active) > ceiling && candidates.length) {
    const left = candidates.shift()!;
    active.splice(active.findIndex(rule => rule.id === left.id), 1);
    const value = evidence?.get(left.id);
    changed.push({ ...archivedRule(left, at, "budget"), note: `Emergency budget archive: ${value?.tasks ?? 0} backing tasks, ${value?.applied ?? 0} applications; oldest application or creation breaks ties. Curation unavailable.` });
    archived.push(left.id);
  }
  return { active, changed, archived };
}

export function appendRule(active: readonly RoleMemoryRule[], incoming: RoleMemoryRule, at: string, bound: number, policy?: RetentionPolicy, lookup: RuleLookup = () => undefined): AppendOutcome {
  const next = leavingOrder(active);
  const changed: RoleMemoryRule[] = [];
  const added: string[] = [];
  const merged: { from: string; into: string }[] = [];
  const duplicate = next.find((rule) => duplicateRule(rule, incoming));
  if (duplicate) {
    changed.push({ ...incoming, state: "merged", reason: "duplicate", mergedInto: duplicate.id, mergedAt: at, changedAt: at });
    merged.push({ from: incoming.id, into: duplicate.id });
    if (operatorAccepted(incoming) || incoming.operatorCorrection || (!duplicate.curatedAt && !duplicate.keptByOperatorAt)) {
      next.splice(next.indexOf(duplicate), 1);
      const refreshed = { ...duplicate, ...mergedDecisionProvenance(duplicate, [incoming]), changedAt: at, ...(incoming.operatorCorrection ? { operatorCorrection: true as const, correctionAt: at } : {}) };
      next.push(refreshed);
      changed.push(refreshed);
    }
  } else {
    next.push(incoming);
    changed.push(incoming);
    added.push(incoming.id);
  }
  // A repeated text hands its cover to the rule it merges into after this.
  const retained = retainRules(next, at, new Set([duplicate?.id ?? incoming.id, ...heldBack(incoming, at, lookup)]), bound, policy, lookup);
  return { active: retained.active, changed: [...changed, ...retained.changed], added, merged, archived: retained.archived };
}

/** Letters and digits a lesson's rule and why each need. Below this a text is
    too ordinary to tell apart from any other ("x", "Writes raced."), so it
    could not be withheld from outgoing text without withholding everything
    like it; leave_lesson refuses it. */
export const LESSON_MATCH_MIN_CHARS = 16;

export function lettersAndDigits(text: string): number {
  return codePoints((text.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []).join(""));
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Finds a stored lesson in other text. A text with enough letters and digits
    is found by its words, whatever the case, spacing, punctuation or line
    wrapping between them; a shorter one (a record kept from before the
    minimum) only as written, case and spacing aside. Null for a text under
    four characters, which the publication gate ignores too. Pure, so the
    bridge's privacy filter can use it. */
export function lessonPattern(text: string): RegExp | null {
  const source = lessonPatternSource(text);
  return source === null ? null : new RegExp(source, "giu");
}

/** Build without compiling, so callers can bound batches and reject oversized sources. */
export function lessonPatternSource(text: string): string | null {
  const normalized = text.normalize("NFKC");
  const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (codePoints(words.join("")) >= LESSON_MATCH_MIN_CHARS) {
    return `(?<![\\p{L}\\p{N}])${words.map(escapeRegExp).join("[^\\p{L}\\p{N}]+")}(?![\\p{L}\\p{N}])`;
  }
  const exact = normalized.trim().replace(/[.!。]+$/u, "").trim();
  if (codePoints(exact) < 4) return null;
  return `(?<![\\p{L}\\p{N}])${exact.split(/\s+/).map(escapeRegExp).join("\\s+")}(?![\\p{L}\\p{N}])`;
}
