import { isFunctionWord, queryUnits } from "@/lib/search/queryUnits";
import { scopeKind, scopeProject } from "./roleScopes";
import type { RoleMemoryRule } from "./roleTypes";

/* A start carries a bounded part of its reader's rules. This is the one line
   that says how many more there are, what they speak of and how to read them. */

const OPENING = "Left out of this block: ";
const NOTICE = /^Left out of this block: (\d+) more active rules?(?: \(([^)]+)\))?(?:, (\d+) of them swarm rules that search does not hold)?/;
const SUBJECTS = 5;
export const LINE_MAX_BYTES = 400;
/** Words nearly every instruction holds, whatever it is about. */
const GENERIC = new Set(queryUnits((
  "check checks run read use write keep make take give call name find look see ask add set put get list show pass open close start stop end leave send return verify confirm compare record report include require avoid treat follow prefer apply match "
  + "before after when while until unless once then only never always every each any all both same other another more most first last next new old own one two three "
  + "with without into over under between through against within about above below also instead there their them they your you its have has does do did can could should must will would may might need needs using used make sure "
  + "rule rules task work works case cases thing things result results change changes changed current exact real actual whole full single separate given named known right wrong true false value values time times part parts way step steps wait hold fail fails failed file files path paths command commands output text line lines word words need cannot still across instead since because what which where whose "
  + "роби робіть перевір перевіряйте перевіряй використовуй використовуйте запускай запускайте читай читайте пиши пишіть перед після коли якщо тільки лише завжди ніколи кожен кожна кожне інший інші новий старий один перший правило правила завдання робота результат зміна зміни потрібно треба"
).replaceAll(" ", "\n")).map(unit => unit.label));

/** The most common telling words, each counting less in rules an earlier one already named. */
function subjects(rules: readonly RoleMemoryRule[]): string[] {
  const held = new Map<string, { rules: Set<number>; shown: Map<string, number> }>();
  const keys = new Map<string, string | null>();
  const keyOf = (word: string) => {
    let key = keys.get(word);
    if (key === undefined) {
      const unit = queryUnits(word)[0];
      keys.set(word, key = !unit || isFunctionWord(unit) || GENERIC.has(unit.label) ? null : unit.label.replace(/\*$/u, ""));
    }
    return key;
  };
  rules.forEach((rule, index) => {
    // Letters only: an identifier or a number is no subject.
    for (const word of rule.rule.toLowerCase().match(/(?<![\p{L}\p{N}_/.`-])\p{L}{4,20}(?![\p{L}\p{N}_/`])/gu) ?? []) {
      const key = keyOf(word);
      if (!key) continue;
      let entry = held.get(key);
      if (!entry) held.set(key, entry = { rules: new Set(), shown: new Map() });
      entry.rules.add(index);
      entry.shown.set(word, (entry.shown.get(word) ?? 0) + 1);
    }
  });
  const covered = rules.map(() => 0), chosen: string[] = [];
  while (chosen.length < SUBJECTS) {
    let best: { label: string; gain: number } | undefined;
    for (const [label, entry] of held) {
      const gain = [...entry.rules].reduce((sum, index) => sum + 1 / (1 + covered[index]!), 0);
      if (!best || gain > best.gain || (gain === best.gain && label < best.label)) best = { label, gain };
    }
    if (!best) break;
    const entry = held.get(best.label)!;
    for (const index of entry.rules) covered[index]! += 1;
    held.delete(best.label);
    chosen.push([...entry.shown].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0]);
  }
  return chosen;
}

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/** Frozen selections retain the notice, without the omitted rules' texts or ids.
 * The only new omissions on resume are cuts from the surviving delivered set. */
export function leftOutLine(rules: readonly RoleMemoryRule[], scopes: readonly { scope: string }[], prior = ""): string {
  if (!rules.length) return prior;
  const left = [...new Map(rules.map(rule => [rule.id, rule])).values()];
  const saved = NOTICE.exec(prior);
  const count = Number(saved?.[1] ?? 0) + left.length;
  // Rules shipped with Delegatus are not in the searched store.
  const shipped = Number(saved?.[3] ?? 0) + left.filter(rule => scopeKind(rule.scope) === "swarm").length;
  const key = scopes.map(({ scope }) => scopeKind(scope) === "project" ? scopeProject(scope) : null).find(Boolean);
  const project = key && byteLength(key) <= 120 && !/\s/u.test(key) ? key : null;
  const about = [...new Set([...(saved?.[2]?.split(", ") ?? []), ...subjects(left)])].slice(0, SUBJECTS);
  while (true) {
    const line = `${OPENING}${count} more active rule${count === 1 ? "" : "s"}${about.length ? ` (${about.join(", ")})` : ""}${shipped ? `, ${shipped} of them swarm rules that search does not hold` : ""}. Find one with search_memory: ${project ? `project ${project}, ` : ""}kind instruction, one or two words or a rule id.`;
    if (byteLength(line) <= LINE_MAX_BYTES || !about.length) return line;
    about.pop();
  }
}

/** The line a stored block gave, for a later rendering of the same start. */
export const storedLeftOutLine = (block: string) => block.split("\n").find(line => line.startsWith(OPENING)) ?? "";

/** Frozen subjects have no scope labels. When some omissions came from the
 * pack, keep only the local count and search instructions on opt-out. */
export function localLeftOutLine(block: string): string {
  const line = storedLeftOutLine(block);
  const saved = NOTICE.exec(line);
  if (!saved?.[3]) return line;
  const count = Number(saved[1]) - Number(saved[3]);
  return count > 0 ? `${OPENING}${count} more active rule${count === 1 ? "" : "s"}${line.slice(saved[0].length)}` : "";
}
