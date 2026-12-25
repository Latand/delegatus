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

function acceptedAtSource(rule: RoleMemoryRule): boolean {
  return (rule.source.origin === "decision" && rule.source.reviewId !== undefined) || legacyAcceptedRules.some(id => id === rule.id);
}

export function operatorAccepted(rule: RoleMemoryRule): boolean {
  return acceptedAtSource(rule) || !!rule.acceptedDecisionIds?.length;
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

export function ruleLine(rule: Pick<RoleMemoryRule, "id" | "rule" | "why">): string {
  return `- [${rule.id}] ${rule.rule}`;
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

/** The size of a scope as injected: its rule lines, in code points. */
export function scopeChars(rules: readonly Pick<RoleMemoryRule, "id" | "rule" | "why">[]): number {
  return codePoints(rules.map(ruleLine).join("\n"));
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
}

/** Only unavailable curation permits emergency eviction beyond 125% of target.
    Pending operator corrections stay active until the curator reviews them. */
export function retainRules(rules: readonly RoleMemoryRule[], at: string, protectedIds: ReadonlySet<string>, bound: number, policy?: RetentionPolicy): Pick<AppendOutcome, "active" | "changed" | "archived"> {
  const active = leavingOrder(rules);
  const changed: RoleMemoryRule[] = [];
  const archived: string[] = [];
  const ceiling = bound * 1.25;
  if (scopeChars(active) <= ceiling || policy?.canCurate) return { active, changed, archived };
  const evidence = policy?.evidence(active);
  const newest = active.reduce((latest, rule) => rule.createdAt > latest.createdAt
    || rule.createdAt === latest.createdAt && rule.id > latest.id ? rule : latest, active[0]);
  const candidates = active.filter(rule => rule.id !== newest?.id && !protectedIds.has(rule.id) && !rule.keptByOperatorAt && !operatorAccepted(rule) && !pendingCorrection(rule)).sort((a, b) => {
    const left = evidence?.get(a.id), right = evidence?.get(b.id);
    return (left?.tasks ?? 0) - (right?.tasks ?? 0)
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

export function appendRule(active: readonly RoleMemoryRule[], incoming: RoleMemoryRule, at: string, bound: number, policy?: RetentionPolicy): AppendOutcome {
  const next = leavingOrder(active);
  const changed: RoleMemoryRule[] = [];
  const added: string[] = [];
  const merged: { from: string; into: string }[] = [];
  const duplicate = next.find((rule) => sameRule(rule.rule, incoming.rule));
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
  const retained = retainRules(next, at, new Set([duplicate?.id ?? incoming.id]), bound, policy);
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
