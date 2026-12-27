import type { RoleMemoryRule } from "./roleTypes";
import type { SelectionScopes } from "./roleSelect";
import type { RoleSelectionProvider } from "./roleSelectionProvider";
import { ruleLine } from "./roleConsolidate";
import { scopeBound } from "./roleScopes";

export const CORPUS_AT = "2026-10-22T00:00:00.000Z";
export const CORPUS_PROJECT = "selection-fixture";
export const localSelectionProvider: RoleSelectionProvider = {
  id: "fixture", model: "local",
  async readKey() { return null; },
  prepare() { throw Error("the local corpus must never call a provider"); },
};
export function corpusRule(index: number, scope: string, text?: string): RoleMemoryRule {
  const phrases = ["Check durable receipt ownership before replay.", "Inspect translated labels and theme boundaries.", "Read the amber ledger before writing the next revision.", "Keep telescope observations beside the star chart."];
  return { kind: "rule", id: `r_${index.toString(16).padStart(16, "0")}`, scope,
    rule: text ?? `${phrases[index % phrases.length]} ${["a", "ї", "界", "🪐"][index % 4].repeat(20 + index % 61)}`,
    why: "The synthetic ledger needs a repeatable check.", state: "active", hints: [],
    createdAt: CORPUS_AT, changedAt: CORPUS_AT,
    source: { project: CORPUS_PROJECT, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "fixture" } };
}
export function selectionCorpus(size: number, wide = false): { scopes: SelectionScopes; brief: string } {
  const names = [`role:${CORPUS_PROJECT}:builder`, "role:*:builder", `project:${CORPUS_PROJECT}`, "machine", "swarm:builder"];
  const scopes = names.map(scope => ({ scope, rules: [] as RoleMemoryRule[] }));
  for (let i = 0; i < size; i++) {
    const scope = scopes[i % scopes.length];
    const rule = corpusRule(i + 1, scope.scope, wide ? `Receipt ownership ${"界🪐".repeat(65 + i % 11)}` : undefined);
    if (i < 5) rule.keptByOperatorAt = CORPUS_AT;
    scope.rules.push(rule);
  }
  return { scopes, brief: "Check durable receipt ownership and translated labels before replaying the amber ledger." };
}

export const LAYERED_PROJECT = "layered-fixture";
/** A store filled to its targets, as a curator leaves it: principles in the two
    shared scopes, practices and specifics elsewhere, most linked to one. Rule
    lengths follow the installation's (about 100 to 300 code points). */
export function layeredStore(character = "a", roleId = "builder"): RoleMemoryRule[] {
  const topics = ["receipt ownership before a replay", "translated labels on a narrow screen", "ledger revisions before a write", "queued launches after a restart",
    "cached reads behind a lock", "rendered frames in both themes", "retries of an unconfirmed send", "scratch directories after a stage"];
  const rules: RoleMemoryRule[] = [];
  const everywhere = `role:*:${roleId}`, principles = new Map<string, string[]>([[everywhere, []], ["machine", []]]);
  for (const scope of [everywhere, "machine", `role:${LAYERED_PROJECT}:${roleId}`, `project:${LAYERED_PROJECT}`]) {
    const own = principles.get(scope), served = principles.get(scope.startsWith("role:") ? everywhere : "machine")!;
    const count = scope === everywhere ? 8 : own ? 5 : 0;
    for (let n = 0, used = 0; ; n++) {
      const index = rules.length, principle = n < count;
      const length = principle ? 150 : 100 + (index * 37) % 200;
      const opening = `Check ${topics[index % topics.length]} marker${index} `;
      const rule = corpusRule(index + 1, scope, opening + character.repeat(length - opening.length));
      used += [...ruleLine(rule)].length + (n ? 1 : 0);
      if (used > scopeBound(scope)) break;
      rules.push({ ...rule, curatedAt: CORPUS_AT, layer: principle ? "principle" : n % 3 ? "practice" : "specific",
        ...(principle || n % 4 === 0 ? {} : { parent: served[n % served.length] }) });
      if (principle) own!.push(rule.id);
    }
  }
  return rules;
}
