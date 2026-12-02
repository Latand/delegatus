import { createHash } from "node:crypto";
import { deliveredRuleToConversation, deliveredRuleVersions } from "./deliveryLedger";
import { mergeSurvivor } from "./roleConsolidate";
import { activeRoleRuleRows } from "./roleViewSource";
import { roleMemoryCollection, RoleMemoryRefusal } from "./roleStore";
import type { RoleMemoryRule } from "./roleTypes";
import { memoryIndex } from "./service";
import { roleMemoryEnabled } from "./settings";

// Bound keyed history reads and the number of receipts examined for legacy merges.
const historyLimit = 256;
const unreadable = "cite one active rule readable by Legatus for this project, or submit the decision without a ruleId";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Check the one citation inside the form's write admission. */
export function legatusDecisionRule(project: string, conversationId: string, ruleId: unknown): string | undefined {
  if (ruleId === undefined) return undefined;
  if (!roleMemoryEnabled() || typeof ruleId !== "string" || !/^r_[a-f0-9]{16}$/.test(ruleId)) {
    throw new RoleMemoryRefusal("RULE_NOT_READABLE", unreadable);
  }
  const store = roleMemoryCollection();
  const rows = new Map<string, RoleMemoryRule | null>();
  function lookup(id: string) {
    if (!rows.has(id) && rows.size < historyLimit) {
      const row = store?.get(`r:${id}`);
      rows.set(id, row?.kind === "rule" ? row : null);
    }
    return rows.get(id);
  }

  const cited = lookup(ruleId);
  let owner = cited;
  if (cited?.versionOf) {
    owner = lookup(cited.versionOf);
    if (!owner?.versions?.slice(-historyLimit).includes(cited.id)) throw new RoleMemoryRefusal("RULE_NOT_READABLE", unreadable);
  }
  const survivor = owner && mergeSurvivor(owner.id, lookup);
  if (survivor?.state !== "active" || !activeRoleRuleRows({ project, reader: "legatus", id: survivor.id, limit: 1 }).length) {
    throw new RoleMemoryRefusal("RULE_NOT_READABLE", unreadable);
  }
  const current = { id: survivor.id, hash: digest(survivor.rule) };
  if (deliveredRuleToConversation(conversationId, current.id, current.hash)
    || memoryIndex().openedLegatusRule(current.id, conversationId, current.hash)) return current.id;

  // A snapshot's receipt carries the id under which its text was active.
  function* versionsOf(source: RoleMemoryRule) {
    yield { id: source.id, hash: digest(source.rule) };
    for (const id of new Set((source.versions ?? []).slice(-historyLimit).reverse())) {
      const version = lookup(id);
      if (version?.versionOf === source.id) yield { id: source.id, hash: digest(version.rule) };
    }
  }

  const history = [];
  // The rows read so far form the cited id's verified path to the survivor.
  const sources = new Set([...rows.values()].filter((row): row is RoleMemoryRule => !!row && !row.versionOf));
  let edges = 0;
  for (const source of sources) {
    for (const version of versionsOf(source)) history.push(version);
    for (const id of source.mergedFrom ?? []) {
      if (++edges > historyLimit) break;
      const predecessor = lookup(id);
      if (predecessor?.state === "merged" && !predecessor.versionOf && predecessor.mergedInto === source.id) {
        sources.add(predecessor);
      }
    }
  }
  if (history.length > 1 && (deliveredRuleVersions(conversationId, 1, history).length
    || memoryIndex().openedLegatusRuleVersions(conversationId, 1, history).length)) return current.id;

  // Some merges record only mergedInto on the source. Follow actually seen
  // ids forward, using the same read budget and live-edge checks.
  function leadsHere(proof: { id: string; hash: string }) {
    const source = lookup(proof.id);
    if (!source || sources.has(source) || mergeSurvivor(source.id, lookup)?.id !== current.id) return false;
    for (const version of versionsOf(source)) if (version.hash === proof.hash) return true;
    return false;
  }
  if (deliveredRuleVersions(conversationId, historyLimit).some(leadsHere)
    || memoryIndex().openedLegatusRuleVersions(conversationId, historyLimit).some(leadsHere)) return current.id;

  throw new RoleMemoryRefusal("RULE_NOT_DELIVERED",
    `cite a rule this Legatus conversation received or opened. Open the active rule ${current.id} with search_memory and retry, or omit ruleId`);
}
