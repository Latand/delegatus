import { createHash } from "node:crypto";
import type { LessonRequestRow, RoleMemoryRule, RuleView, ScopeView } from "./roleTypes";
import { canonicalRuleText, operatorHeld } from "./roleConsolidate";

/** These signals guide the curator. A task can
 * give a rule or a pair at most one vote, even over several fix rounds. */
type ReaderRule = Pick<RoleMemoryRule, "id" | "rule">;
export type RuleSignal = {
  repeatedTasks: number;
  appliedTasks: number;
  misledTasks: number;
  /** Other rules both used and readable in this particular set. */
  together: { id: string; tasks: number }[];
};

type Observation = Pick<LessonRequestRow, "project" | "taskId" | "applied" | "misled" | "repeated" | "markHashes">;
const blank = () => ({ applied: new Set<string>(), misled: new Set<string>(), repeated: new Set<string>(),
  connections: new Map<string, Set<string>>() });

/** Match by exact delivered wording. An older receipt with no hash cannot
 * establish that a later formulation worked. An id alone is insufficient. */
export function ruleSignals(rules: readonly ReaderRule[], observations: readonly Observation[]): Map<string, RuleSignal> {
  if (!observations.length || !rules.length) return new Map();
  const versions = new Map(rules.map(r => [r.id, createHash("sha256").update(r.rule).digest("hex")]));
  const votes = new Map<string, ReturnType<typeof blank>>();
  for (const event of observations) {
    // Two pipelines can be retries of the same task. Keep unassigned
    // feedback on its receipt until a distinct task can be established.
    if (!event.markHashes || !event.taskId) continue;
    const task = JSON.stringify([event.project, event.taskId]);
    const used = new Set<string>();
    for (const key of ["applied", "misled", "repeated"] as const) {
      for (const id of event[key] ?? []) {
        if (!versions.has(id) || versions.get(id) !== event.markHashes[id]) continue;
        const vote = votes.get(id) ?? blank();
        votes.set(id, vote);
        vote[key].add(task);
        if (key === "applied") used.add(id);
      }
    }
    // Co-delivery is automatic. Only a joint application in one answer
    // establishes co-use. Keep the graph local to the supplied reader set.
    for (const id of used) {
      const links = votes.get(id)!.connections;
      for (const peer of used) if (peer !== id) {
        const jointly = links.get(peer) ?? new Set<string>();
        links.set(peer, jointly.add(task));
      }
    }
  }
  const out = new Map<string, RuleSignal>();
  for (const [id, v] of votes) {
    const together = [...v.connections].flatMap(([peer, tasks]) => {
      const other = votes.get(peer)!;
      // Shared use in two independent tasks is the smallest reproducible
      // observation. Normalize by individual use so a ubiquitous rule alone
      // cannot force an unrelated one to the front.
      if (tasks.size < 2 || v.misled.size || other.misled.size) return [];
      return [{ id: peer, tasks: tasks.size, strength: tasks.size / Math.sqrt(v.applied.size * other.applied.size) }];
    }).sort((a, b) => b.strength - a.strength || b.tasks - a.tasks || a.id.localeCompare(b.id))
      .slice(0, 3).map(({ id, tasks }) => ({ id, tasks }));
    out.set(id, { appliedTasks: v.applied.size, misledTasks: v.misled.size, repeatedTasks: v.repeated.size, together });
  }
  return out;
}

/** Preserve the curator's order on ties and the operator's priority.
 * Repeated errors put the check first within its own level. The strongest
 * co-used companions follow, without changing applicability or authority. */
export function orderForLaunch(rules: RoleMemoryRule[], signals: ReadonlyMap<string, RuleSignal>): RoleMemoryRule[] {
  if (![...signals.values()].some(v => v.repeatedTasks > 0 && !v.misledTasks || v.together.length > 0)) return rules;
  const rank = (rule: RoleMemoryRule) => {
    const signal = signals.get(rule.id);
    if (operatorHeld(rule)) return Number.MAX_SAFE_INTEGER;
    return signal && !signal.misledTasks ? signal.repeatedTasks : 0;
  };
  const ordered = rules.slice().sort((a, b) => rank(b) - rank(a));
  const pool = new Map<string, RoleMemoryRule[]>();
  for (const rule of ordered) {
    const group = pool.get(rule.id) ?? [];
    group.push(rule);
    pool.set(rule.id, group);
  }
  const result: RoleMemoryRule[] = [];
  const take = (id: string) => {
    const rows = pool.get(id);
    if (rows) { result.push(...rows); pool.delete(id); }
  };
  // Reserve every promoted position before grouping lower-ranked peers.
  for (const rule of ordered) if (rank(rule) > 0) take(rule.id);
  for (const rule of ordered) {
    take(rule.id);
    for (const link of signals.get(rule.id)?.together ?? []) take(link.id);
  }
  return result;
}

/** A return is a cue to inspect the earlier abstraction. A match cannot
 * automatically reverse an archival, lift a restriction or join two rules. */
export function reviewSignals(scope: Pick<ScopeView, "active" | "left">, observations: readonly Observation[]) {
  const votes = ruleSignals(scope.active, observations);
  const earlier = new Map<string, RuleView>();
  const key = (rule: RuleView) => JSON.stringify([canonicalRuleText(rule.rule), rule.expiresAt ?? null]);
  for (const previous of scope.left) {
    if (previous.reason === "deleted" || previous.reason === "contradicted") continue;
    const text = key(previous);
    if (!earlier.has(text)) earlier.set(text, previous);
  }
  const reviews = new Map<string, Partial<RuleSignal> & { returnedFrom?: string; checkAbstraction?: boolean }>();
  for (const rule of scope.active) {
    const signal = votes.get(rule.id);
    const prior = earlier.get(key(rule));
    const returnedFrom = prior && prior.id !== rule.id && prior.changedAt <= rule.createdAt ? prior.id : undefined;
    const checkAbstraction = !!returnedFrom || !!signal?.repeatedTasks && !!(rule.revisedBy?.by === "curator" || rule.mergedFrom?.length || rule.parent);
    if (signal || checkAbstraction) reviews.set(rule.id, {
      ...signal, ...(returnedFrom ? { returnedFrom } : {}), ...(checkAbstraction ? { checkAbstraction } : {}),
    });
  }
  return reviews;
}
