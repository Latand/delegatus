import { waitForStateLock } from "@/lib/state/lockWait";
import { canonicalScope } from "../roleStore";
import { lessonText, type CheckDecision, type RoleMemoryRule, type RuleMark } from "../roleTypes";
import { markedRules, ruleMarks, storedScopes } from "../ruleMarks";
import { ruleFactsDatabase } from "../roleViewSource";
import { curationCollection, passIsLive, passMetadata, type CuratorPass } from "./store";

/* The curator's side of "worth a check" (../ruleMarks.ts). A marked rule leads
   its scope's pages and its scope leads the pass. What the curator then does to
   the rule is its decision, and the note it gives is the reason. A rule it left
   alone keeps its mark, and so does one whose mark it never read: a report that
   came in after the page was read is not settled by an edit made without it. */

export const CHECK_STEP = `Rules worth a check. An entry with worthACheck comes first in its scope, and scopes that hold one come first in reviewScopes. reasons says why: private means the wording may hold private data, misled means that agents reported that the rule misled them since your last decision, and misled counts those reports. Decide every such rule in the same apply as its scope. Use keep [{id, note}] when the rule is right as it stands, rewrite it when the wording is at fault, or archive or merge it when it should not stay. The note is the reason that people read under the rule, so make it one plain sentence and never repeat the private value in it. A rule you leave without a decision keeps its mark and returns in the next pass. Protected rules keep their protection: settle their mark with keep, or with a merge where one is allowed. check on an entry is your last decision.`;

/** Longest reason kept under a rule; an editorial note may be longer. */
const REASON_CHARS = 300;

/** What this page adds to its entries. */
export const checksFor = (ids: readonly string[]) => ruleMarks(ruleFactsDatabase(), ids);

/** How many rules of each scope wait for a check, and whether this pass has yet to read a mark there. */
export function checksByScope(pass: CuratorPass, scopes: readonly string[]): Map<string, { count: number; unread: boolean }> {
  const db = ruleFactsDatabase(), wanted = new Set(scopes), read = (passMetadata(pass.id) ?? pass).checksRead ?? {};
  const counts = new Map<string, { count: number; unread: boolean }>();
  for (const { id, scope, mark } of markedRules(db, storedScopes(db, "role_memory_rule_facts").filter(scope => wanted.has(canonicalScope(scope))))) {
    const key = canonicalScope(scope), held = counts.get(key);
    counts.set(key, { count: (held?.count ?? 0) + 1, unread: !!held?.unread || mark.at > (read[id] ?? "") });
  }
  return counts;
}

/** Remember the marks this pass was shown, so that a decision covers those and no later one. */
export async function recordChecksRead(id: string, entries: readonly Record<string, unknown>[], signal?: AbortSignal): Promise<void> {
  const shown = entries.flatMap(entry => entry.worthACheck ? [[entry.id as string, (entry.worthACheck as RuleMark).at] as const] : []);
  if (!shown.length) return;
  await waitForStateLock("memory.curation-checks-read", () => curationCollection(true)!.boundedPatch(2, tx => {
    const pass = tx.get(`r:${id}`);
    if (pass?.kind !== "pass" || !passIsLive(pass) || shown.every(([rule, at]) => pass.checksRead?.[rule] === at)) return;
    tx.put({ ...pass, checksRead: { ...pass.checksRead, ...Object.fromEntries(shown) } });
  }), { signal });
}

const reason = (note: string) => {
  const line = [...lessonText(note)];
  return line.length > REASON_CHARS ? `${line.slice(0, REASON_CHARS - 1).join("")}…` : line.join("");
};

/** Store the decision this call made on each marked rule. `work` holds the rules as the call leaves them. */
export function settleChecks(input: {
  pass: CuratorPass; keep?: { id: string; note: string }[]; now: string;
  before: ReadonlyMap<string, RoleMemoryRule>; work: Map<string, RoleMemoryRule>;
  note: (value: unknown) => string; refuse: (code: string, message: string) => never;
}): void {
  const { pass, before, work, now, refuse } = input;
  const same = (id: string) => { const a = before.get(id)!, b = work.get(id)!; return b.state === "active" && a.rule === b.rule && a.why === b.why; };
  const kept = new Map<string, string>();
  for (const item of input.keep ?? []) {
    if (kept.has(item.id) || before.get(item.id)?.state !== "active") refuse("CURATE_INVALID", "keep names a rule in use in a named scope, once");
    if (!same(item.id)) refuse("CURATE_PARTITION", "a kept rule has no other disposition in the call");
    kept.set(item.id, input.note(item.note));
  }
  for (const [id, seen] of Object.entries(pass.checksRead ?? {})) {
    const held = before.get(id), next = work.get(id);
    if (held?.state !== "active" || !next || seen <= (held.check?.through ?? "")) continue;
    const decision: CheckDecision | null = next.state !== "active" ? "remove" : !same(id) ? "reword" : kept.has(id) ? "keep" : null;
    if (decision) work.set(id, { ...next, check: { at: now, through: seen, pass: pass.id, decision, why: reason(kept.get(id) ?? next.note ?? "") } });
  }
}
