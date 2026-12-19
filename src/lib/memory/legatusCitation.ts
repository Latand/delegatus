import { deliveredRuleVersions } from "./deliveryLedger";
import { mergeSurvivor } from "./roleConsolidate";
import { activeRoleRuleRows, mergedRulePredecessors, retainedRuleWording, ruleWordingHash } from "./roleViewSource";
import { roleMemoryCollection, RoleMemoryRefusal } from "./roleStore";
import type { RoleMemoryRule } from "./roleTypes";
import { memoryIndex } from "./service";
import { roleMemoryEnabled } from "./settings";

// Bound merge traversal independently of the number of wordings or unrelated opens.
const historyLimit = 256;
const unreadable = "cite one active rule readable by Legatus for this project, or submit the decision without a ruleId";

/** Check the one citation inside the form's write admission. */
export function legatusDecisionRule(project: string, conversationId: string, ruleId: unknown): { ruleId: string; ruleHash: string } | undefined {
  if (ruleId === undefined) return undefined;
  if (!roleMemoryEnabled() || typeof ruleId !== "string" || !/^r_[a-f0-9]{16}$/.test(ruleId)) {
    throw new RoleMemoryRefusal("RULE_NOT_READABLE", unreadable);
  }
  const store = roleMemoryCollection();
  const rows = new Map<string, RoleMemoryRule | null>();
  function lookup(id: string) {
    if (!rows.has(id)) {
      const row = store?.get(`r:${id}`);
      rows.set(id, row?.kind === "rule" ? row : null);
    }
    return rows.get(id);
  }

  const cited = lookup(ruleId);
  let owner = cited;
  if (cited?.versionOf) {
    owner = lookup(cited.versionOf);
    if (!owner?.versions?.includes(cited.id)) throw new RoleMemoryRefusal("RULE_NOT_READABLE", unreadable);
  }
  const survivor = owner && mergeSurvivor(owner.id, id => rows.has(id) || rows.size < historyLimit ? lookup(id) : null);
  if (survivor?.state !== "active" || !activeRoleRuleRows({ project, reader: "legatus", id: survivor.id, limit: 1 }).length) {
    throw new RoleMemoryRefusal("RULE_NOT_READABLE", unreadable);
  }
  const citation = { ruleId: survivor.id, ruleHash: ruleWordingHash(survivor.rule) };
  function hasProof(ids: string[]) {
    for (const proofs of [memoryIndex().openedLegatusRuleVersions(conversationId, ids), deliveredRuleVersions(conversationId, ids)]) {
      for (const proof of proofs) {
        const source = lookup(proof.id);
        if (source && retainedRuleWording(source, proof.hash) !== undefined) return true;
      }
    }
    return false;
  }

  // First try the cited path, which already proves its forward links. Read
  // other predecessors only when the conversation needs one of their receipts.
  const path = [...rows.values()].flatMap(row => row && !row.versionOf ? [row.id] : []);
  if (hasProof(path)) return citation;
  const predecessors = mergedRulePredecessors(survivor.id, historyLimit).filter(id => !rows.has(id));
  if (predecessors.length && hasProof(predecessors)) return citation;

  throw new RoleMemoryRefusal("RULE_NOT_DELIVERED",
    `cite a rule this Legatus conversation received or opened. Open the active rule ${survivor.id} with search_memory and retry, or omit ruleId`);
}
