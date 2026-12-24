import type { PanelLocatedRule, PanelRule, RoleMemoryPanelView } from "@/lib/memory/rolePanel";
import type { RoleMemoryProjectView, RuleView, ScopeView } from "@/lib/memory/roleTypes";
import type { LevelReading, Rows, RulesReading } from "./projectRules";

/* A project's rules written as one full view, answered the way
   GET /api/role-memory answers them: page by page. DOM tests and the browser
   drivers share it, so a sample is written once. */

const PAGE = 32;

export function panelRuleOf(rule: RuleView, view?: RoleMemoryProjectView): PanelRule {
  const { versions, mergedFrom, importSource, operatorAccepted: _accepted, ...kept } = rule;
  const other = rule.state === "active" ? undefined : rule.against ?? rule.mergedInto;
  const active = other ? view?.scopes.flatMap(scope => scope.active).find(candidate => candidate.id === other) : undefined;
  return { awaitingCuration: !rule.curatedAt || rule.revisedBy?.by === "agent" && rule.revisedBy.at > rule.curatedAt, ...kept,
    versionCount: versions?.length ?? 0, mergedCount: mergedFrom?.length ?? 0,
    ...(importSource ? { importSource: { candidate: importSource.candidate, engine: importSource.engine, sha256: importSource.sha256, importId: importSource.importId, occurrenceCount: importSource.occurrences.length } } : {}),
    ...(active ? { counterpart: { id: active.id, rule: active.rule } } : {}) };
}
const rows = <T>(items: T[]): Rows<T> => ({ items, more: false, read: true, pages: 1 });

/** One level with every rule read. */
export const levelReading = (scope: ScopeView, view?: RoleMemoryProjectView): LevelReading => ({
  scope: scope.scope, kind: scope.kind, roleId: scope.roleId, revision: scope.revision, bound: scope.bound, chars: scope.chars,
  activeCount: scope.active.length, leftCount: scope.left.length,
  active: rows(scope.active.map(rule => panelRuleOf(rule, view)).reverse()), left: rows(scope.left.map(rule => panelRuleOf(rule, view))),
});
export const rulesReading = (view: RoleMemoryProjectView): RulesReading => ({
  project: view.project, enabled: view.enabled, ...(view.pausedBy ? { pausedBy: view.pausedBy } : {}), located: [],
  scopes: view.scopes.map(scope => levelReading(scope, view)),
  curation: { lastAt: view.curation?.lastAt ?? null, nextAt: view.curation?.nextAt ?? null, passes: rows((view.curation?.passes ?? []).map(({ skipped, ...pass }) => ({ ...pass, skippedCount: skipped?.length ?? 0 }))) },
});

/** The answer to one GET of the rules window. */
export function rolePanelAnswer(view: RoleMemoryProjectView, request: Request | string, page = PAGE): Response {
  const query = new URL(typeof request === "string" ? request : request.url, "http://localhost").searchParams;
  const kind = query.get("panel"), target = query.get("target") ?? "", cursor = query.get("cursor");
  const scope = view.scopes.find(candidate => candidate.scope === target);
  const paged = <T>(items: T[], stamp = "") => {
    const [held, at] = cursor ? cursor.split("_") : [stamp, "0"], from = Number(at);
    if (held !== stamp) return null;
    return { items: items.slice(from, from + page), next: from + page < items.length ? `${stamp}_${from + page}` : null };
  };
  const send = (body: object | null) => body ? Response.json(body) : Response.json({}, { status: 400 });
  const { curation, passes } = { curation: view.curation, passes: rulesReading(view).curation.passes.items };
  if (kind === "overview") {
    const overview: RoleMemoryPanelView = { project: view.project, enabled: view.enabled, ...(view.pausedBy ? { pausedBy: view.pausedBy } : {}),
      scopes: view.scopes.map(({ scope, kind, roleId, revision, bound, active, left }) => ({ scope, kind, roleId, revision, bound, activeCount: active.length, leftCount: left.length })), scopeNext: null,
      curation: { lastAt: curation?.lastAt ?? null, passes: passes.slice(0, page), next: passes.length > page ? `_${page}` : null } };
    return send(overview);
  }
  if (kind === "schedule") return send({ nextAt: curation?.nextAt ?? null });
  if (kind === "passes") return send(paged(passes));
  if (kind === "active" && scope) {
    const read = levelReading(scope, view), found = paged(read.active.items, String(scope.revision));
    return send(found && { ...found, count: read.activeCount, revision: read.revision, ...(cursor ? {} : { chars: read.chars }) });
  }
  if (kind === "left" && scope) return send(paged(levelReading(scope, view).left.items));
  if (kind === "versions") return send(paged(view.scopes.flatMap(held => [...held.active, ...held.left]).find(rule => rule.id === target)?.versions?.slice().reverse() ?? []));
  if (kind === "rule") {
    const items: PanelLocatedRule[] = target.split(",").flatMap(id => view.scopes.flatMap(held => [...held.active, ...held.left].filter(rule => rule.id === id).map(rule => ({ scope: held.scope, rule: panelRuleOf(rule, view) }))));
    return send({ items, next: null });
  }
  return send(null);
}

/** What the server holds after a press. */
export function pressedView(view: RoleMemoryProjectView, action: string, id: string, at = "2026-10-16T12:00:00.000Z"): RoleMemoryProjectView {
  return { ...view, scopes: view.scopes.map(scope => {
    const active = scope.active.find(rule => rule.id === id), left = scope.left.find(rule => rule.id === id);
    const revision = scope.revision + 1;
    if (action === "delete" && active) return { ...scope, revision, active: scope.active.filter(rule => rule !== active), left: [{ ...active, state: "archived", reason: "deleted", changedAt: at }, ...scope.left] };
    if (action === "restore" && left) {
      const { reason: _reason, ...kept } = left;
      return { ...scope, revision, left: scope.left.filter(rule => rule !== left), active: [...scope.active, { ...kept, state: "active", changedAt: at }] };
    }
    const owner = action === "revert" ? scope.active.find(rule => rule.versions?.some(version => version.id === id)) : undefined;
    const version = owner?.versions?.find(candidate => candidate.id === id);
    return version ? { ...scope, revision, active: scope.active.map(rule => rule === owner ? { ...rule, rule: version.rule, why: version.why, hints: version.hints, changedAt: at, versions: rule.versions!.filter(other => other !== version) } : rule) } : scope;
  }) };
}

/** The earlier texts of `rules`, as if their lists had been opened. */
export const earlierTexts = (rules: RuleView[]) => ({
  of: ({ id }: PanelRule) => ({ rows: rows(rules.find(rule => rule.id === id)?.versions?.slice().reverse() ?? []), failed: false }),
  want: () => {}, retry: () => {},
});
