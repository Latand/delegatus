import { activeRoleRules } from "./roleViewSource";
import { scopeProject } from "./roleScopes";
import { projectAliasResolver } from "@/lib/projects/aliases";

/** Live reads keep rewrites, moves and archives visible without an index copy. */
export function searchRoleRules(input: { project?: string; reader?: "legatus"; terms?: string[]; id?: string; limit?: number }) {
  const { rows, readable } = activeRoleRules({ ...input, limit: input.limit ?? Infinity });
  // One alias snapshot for the whole search: a broad question matches every rule.
  const canonical = projectAliasResolver();
  const items = rows.map(rule => {
    const project = scopeProject(rule.scope);
    return {
      id: rule.id, engine: "shared" as const, kind: "instruction" as const,
      scope: project ? "project" as const : "global" as const,
      project: project ? canonical(project) : null,
      sourcePath: "Delegatus role memory", sourceKind: "role_rule" as const,
      title: rule.id, summary: rule.rule, body: rule.rule, writtenAt: rule.changedAt,
      flags: "[]",
    };
  });
  return { items, readable };
}
