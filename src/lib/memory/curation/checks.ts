import { projectAliasKeys } from "@/lib/projects/aliases";
import { waitForStateLock } from "@/lib/state/lockWait";
import { scopeProject } from "../roleScopes";
import { canonicalScope } from "../roleStore";
import { lessonText, waitsForCheck, wordingId, type CheckDecision, type CheckSeen, type RoleMemoryRule, type StoredChangeKind } from "../roleTypes";
import { markedRules, ruleMarks, storedLevels } from "../ruleMarks";
import { ruleFactsDatabase } from "../roleViewSource";
import { curationCollection, passIsLive, passMetadata, type CuratorPass } from "./store";

/* The curator's side of "worth a check" (../ruleMarks.ts). A marked rule leads
   its scope's pages, and a scope with a new mark leads the pass. What the
   curator then does to the rule is its decision, and the note it gives is the
   reason. A rule it left alone keeps its mark, and so does one whose mark it
   never read: a report that came in after the page was read is not settled by
   an edit made without it. */

export const CHECK_STEP = `Rules worth a check. An entry with worthACheck comes first in its scope. Scopes with a mark that came after their last review lead reviewScopes; places are kept there for waiting corrections and for the scope longest without a review. reasons says why: private means the wording may hold private data, or held it before an edit that no curator has seen, misled means that agents reported that the rule misled them since your last decision, and misled counts those reports. Decide every such rule in the same apply as its scope. Use keep [{id, note}] when the rule is right as it stands, rewrite it when the wording is at fault, or archive or merge it when it should not stay. The note is the reason that people read under the rule, so make it one plain sentence and never repeat the private value in it. A rule you leave without a decision keeps its mark and returns in a later pass. Protected rules keep their protection: settle their mark with keep, or with a merge where one is allowed. A merge into a marked rule settles its mark as well: its note is then the reason, unless keep gives another. check on an entry is your last decision.`;

/** Longest reason kept under a rule; an editorial note may be longer. */
const REASON_CHARS = 300;

/** The marks this page adds to its entries. */
export const checksFor = (ids: readonly string[]) => ruleMarks(ruleFactsDatabase(), ids);

const list = (keys: readonly string[] = []) => [...keys].sort().join("\n");
/** Whether two readings showed the same mark. */
const sameSeen = (a: CheckSeen, b: CheckSeen) => a.wording === b.wording && a.private === b.private && a.misled === b.misled && a.through === b.through && list(a.reports) === list(b.reports);

export type ScopeChecks = { count: number; /** This pass has yet to read a mark there. */ unread: boolean; /** When the newest mark was set. */ at: string };
/** The rules of each scope that wait for a check. */
export function checksByScope(pass: CuratorPass, scopes: readonly string[]): Map<string, ScopeChecks> {
  const read = (passMetadata(pass.id) ?? pass).checksRead ?? {}, counts = new Map<string, ScopeChecks>();
  const keys = new Map([...new Set(scopes.flatMap(scope => scopeProject(scope) ?? []))].map(project => [project, projectAliasKeys(project)] as const));
  const levels = scopes.flatMap(scope => storedLevels(scope, keys.get(scopeProject(scope) ?? "") ?? []));
  for (const { id, scope, mark, seen } of markedRules(ruleFactsDatabase(), [...new Set(levels)])) {
    const key = canonicalScope(scope), held = counts.get(key);
    counts.set(key, { count: (held?.count ?? 0) + 1, unread: !!held?.unread || !read[id] || !sameSeen(read[id], seen), at: held && held.at > mark.at ? held.at : mark.at });
  }
  return counts;
}

/** Remember the marks this pass was shown, so that a decision covers those and no later one. */
export async function recordChecksRead(id: string, shown: readonly (readonly [rule: string, seen: CheckSeen])[], signal?: AbortSignal): Promise<void> {
  if (!shown.length) return;
  await waitForStateLock("memory.curation-checks-read", () => curationCollection(true)!.boundedPatch(2, tx => {
    const pass = tx.get(`r:${id}`);
    if (pass?.kind !== "pass" || !passIsLive(pass) || shown.every(([rule, seen]) => pass.checksRead?.[rule] && sameSeen(pass.checksRead[rule], seen))) return;
    tx.put({ ...pass, checksRead: { ...pass.checksRead, ...Object.fromEntries(shown) } });
  }), { signal });
}

const reason = (note: string) => {
  const line = [...lessonText(note)];
  return line.length > REASON_CHARS ? `${line.slice(0, REASON_CHARS - 1).join("")}…` : line.join("");
};

/** Whether an earlier decision already answered everything this pass was shown. */
const settled = (held: RoleMemoryRule, seen: CheckSeen) => !!held.check && (!seen.private || !waitsForCheck(held))
  && (!seen.through || seen.through < held.check.through || seen.through === held.check.through && seen.reports!.every(report => held.check!.reports?.includes(report)));

/** Store the decision this call made on each marked rule. `work` holds the rules
 * as the call leaves them. `kept` names those it left as they are, and
 * `answered` those whose present wording it settled: their wait is over. A
 * decision on a wording that the pass never read answers for the reports alone. */
export function settleChecks(input: {
  pass: CuratorPass; keep?: { id: string; note: string }[]; now: string;
  before: ReadonlyMap<string, RoleMemoryRule>; work: Map<string, RoleMemoryRule>;
  /** Rules that others were joined into. */
  targets: ReadonlySet<string>;
  /** The reason the call gave for one of these things done to a rule. */
  said: (id: string, ...kinds: StoredChangeKind[]) => string | undefined;
  note: (value: unknown) => string; refuse: (code: string, message: string) => never;
}): { kept: Map<string, string>; answered: Set<string> } {
  const { pass, before, work, now, targets, said, refuse } = input;
  const same = (id: string) => { const a = before.get(id)!, b = work.get(id)!; return b.state === "active" && a.rule === b.rule && a.why === b.why; };
  const notes = new Map<string, string>(), kept = new Map<string, string>(), answered = new Set<string>();
  for (const item of input.keep ?? []) {
    if (notes.has(item.id) || before.get(item.id)?.state !== "active") refuse("CURATE_INVALID", "keep names a rule in use in a named scope, once");
    if (!same(item.id)) refuse("CURATE_PARTITION", "a kept rule has no other disposition in the call");
    notes.set(item.id, input.note(item.note));
  }
  for (const [id, seen] of Object.entries(pass.checksRead ?? {})) {
    const held = before.get(id), next = work.get(id);
    if (held?.state !== "active" || !next || settled(held, seen)) continue;
    /* Joining others into a rule is a decision on it too, whether or not the join needed other words. */
    const decision: CheckDecision | null = next.state !== "active" ? "remove" : !same(id) ? "reword" : notes.has(id) || targets.has(id) ? "keep" : null;
    const read = seen.wording === wordingId(held);
    if (!decision || !read && !seen.through) continue;
    const why = reason((decision === "remove" ? said(id, "removed", "joined") : decision === "reword" ? said(id, "reworded", "joined", "split") : notes.get(id) ?? said(id, "joined")) ?? next.note ?? "");
    if (decision === "keep") kept.set(id, why);
    if (read) answered.add(id);
    /* A wording mark says nothing of reports: what an earlier decision covered stays covered. */
    const covered = seen.through ? { through: seen.through, reports: [...new Set([...seen.through === held.check?.through ? held.check.reports ?? [] : [], ...seen.reports!])] } : { through: held.check?.through ?? "", ...(held.check?.reports ? { reports: held.check.reports } : {}) };
    work.set(id, { ...next, check: { at: now, ...covered, pass: pass.id, wording: held.check?.wording, decision, why } });
  }
  return { kept, answered };
}
