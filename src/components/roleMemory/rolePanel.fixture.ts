import type { PanelLocatedRule, PanelRule, PanelScope, RoleMemoryPanelView } from "@/lib/memory/rolePanel";
import type { PanelChange, PanelChangeEntry, PanelRun } from "@/lib/memory/ruleChanges";
import type { LevelNumbers, PanelNumbers, PanelRuleFacts } from "@/lib/memory/rulePanelLists";
import type { CuratorPassView, RoleMemoryProjectView, RuleView } from "@/lib/memory/roleTypes";
import { isNew, isReworded, type Rows, type RulesReading } from "./projectRules";

/* A project's rules written as one full view, answered the way
   GET /api/role-memory answers them: page by page. DOM tests and the browser
   drivers share it, so a sample is written once. */

const PAGE = 32;
const WEEK = 7 * 86_400_000;
/** The wide reads name a rule by the text around it, so a sample can leave the facts out. */
export type SampleRule = RuleView & PanelRuleFacts;
/** What a sample adds to the full view: the curator at work and the changes of its runs, by run. */
export type SampleView = RoleMemoryProjectView & { running?: boolean; now?: string; runs?: Record<string, PanelChange[]>; changes?: PanelChange[] };

const latestAt = (view: SampleView) => view.now ?? new Date().toISOString();
export const weekOf = (view: SampleView) => new Date(Date.parse(latestAt(view)) - WEEK).toISOString();

export function panelRuleOf(rule: RuleView, view?: RoleMemoryProjectView): PanelRule {
  const { versions, mergedFrom, importSource, operatorAccepted: _accepted, ...kept } = rule;
  const other = rule.state === "active" ? undefined : rule.against ?? rule.mergedInto;
  const active = other ? view?.scopes.flatMap(scope => scope.active).find(candidate => candidate.id === other) : undefined;
  return { awaitingCuration: !rule.curatedAt || rule.revisedBy?.by === "agent" && rule.revisedBy.at > rule.curatedAt, ...kept,
    ...(rule.state === "active" && rule.hints.length && !("mark" in rule) ? { mark: { reasons: ["private" as const], at: rule.createdAt } } : {}),
    versionCount: versions?.length ?? 0, mergedCount: mergedFrom?.length ?? 0,
    ...(importSource ? { importSource: { candidate: importSource.candidate, engine: importSource.engine, sha256: importSource.sha256, importId: importSource.importId, occurrenceCount: importSource.occurrences.length } } : {}),
    ...(active ? { counterpart: { id: active.id, rule: active.rule } } : {}) };
}
const rows = <T>(items: T[]): Rows<T> => ({ items, more: false, read: true, pages: 1 });
const located = (view: RoleMemoryProjectView, list: "active" | "left"): PanelLocatedRule[] =>
  view.scopes.filter(scope => scope.kind !== "swarm").flatMap(scope => scope[list].map(rule => ({ scope: scope.scope, rule: panelRuleOf(rule, view) })));
const leftAt = (rule: PanelRule) => rule.removed?.at ?? rule.changedAt;

function numbersOf(view: SampleView): PanelNumbers {
  const since = weekOf(view), active = located(view, "active").map(entry => entry.rule), left = located(view, "left").map(entry => entry.rule);
  const count = (rules: PanelRule[]): LevelNumbers => ({ added: rules.filter(rule => isNew(rule, since)).length, reworded: rules.filter(rule => isReworded(rule, since)).length, marked: rules.filter(rule => rule.mark).length });
  const levels = view.scopes.map(({ scope }) => [scope, count(located(view, "active").filter(entry => entry.scope === scope).map(entry => entry.rule))] as const);
  return { since, ...count(active), removed: left.filter(rule => leftAt(rule) >= since).length, removedInAll: left.length,
    levels: Object.fromEntries(levels.filter(([, own]) => own.added || own.reworded || own.marked)) };
}
const panelScopes = (view: RoleMemoryProjectView): PanelScope[] => view.scopes.map(({ scope, kind, roleId, revision, bound, active, left }) => ({ scope, kind, roleId, revision, bound, activeCount: active.length, leftCount: left.length }));
const panelPass = ({ skipped, ...pass }: CuratorPassView) => ({ ...pass, skippedCount: skipped?.length ?? 0 });
export const rulesReading = (view: SampleView): RulesReading => ({
  project: view.project, enabled: view.enabled, ...(view.pausedBy ? { pausedBy: view.pausedBy } : {}), scopes: panelScopes(view), numbers: numbersOf(view),
  curation: { lastAt: view.curation?.lastAt ?? null, nextAt: view.curation?.nextAt ?? null, running: !!view.running, passes: rows((view.curation?.passes ?? []).map(panelPass)) },
});

/** The feed as the stored rules tell it: what was added, reworded and removed, and the runs whose changes the sample names. */
function changesOf(view: SampleView, only: string | null): PanelChangeEntry[] {
  const inRun = new Set(Object.values(view.runs ?? {}).flat().map(change => `${change.did}/${change.id}`));
  const all = [...located(view, "active"), ...located(view, "left")], entries: PanelChangeEntry[] = [];
  const add = (change: PanelChange) => { if (!inRun.has(`${change.did}/${change.id}`)) entries.push({ kind: "change", at: change.at, change }); };
  for (const { scope, rule } of all) {
    const words = { scope, id: rule.id, state: rule.state, rule: rule.rule, why: rule.why }, stored = view.scopes.flatMap(held => [...held.active, ...held.left]).find(held => held.id === rule.id)!;
    add({ ...words, did: "added", at: rule.createdAt, by: rule.stageId === "operator" || rule.stageId === "decision" ? "operator" : "agent", roleId: rule.roleId, stageId: rule.stageId,
      ...(stored.versions?.length ? { rule: stored.versions[0]!.rule, why: stored.versions[0]!.why } : {}) });
    const wordings = [...stored.versions ?? [], rule];
    wordings.forEach(({ rule: text, why, revisedBy }, index) => {
      const before = wordings[index - 1];
      if (revisedBy && before) add({ ...words, rule: text, why, did: "reworded", at: revisedBy.at, by: revisedBy.by, ...(revisedBy.roleId ? { roleId: revisedBy.roleId } : {}), before: { rule: before.rule, why: before.why } });
    });
    if (rule.state !== "active") add({ ...words, did: rule.state === "merged" ? "joined" : "removed", at: leftAt(rule), by: rule.removed?.by ?? (rule.reason === "deleted" ? "operator" : "curator"), ...(rule.reason ? { reason: rule.reason } : {}), ...(rule.counterpart ? { into: rule.counterpart } : {}), ...(rule.note ? { note: rule.note } : {}) });
  }
  for (const change of view.changes ?? []) add(change);
  for (const pass of view.curation?.passes ?? []) {
    const changes = view.runs?.[pass.id];
    if (changes?.length) entries.push({ kind: "run", at: pass.claimedAt, run: runOf(pass, changes) });
  }
  return entries.filter(entry => entry.kind === "run" ? !only || only === "removed" : !only || entry.change.did === only || only === "removed" && entry.change.did === "restored")
    .sort((a, b) => b.at.localeCompare(a.at));
}
function runOf(pass: CuratorPassView, changes: PanelChange[]): PanelRun {
  const groups: PanelRun["groups"] = {};
  for (const change of changes) { const group = groups[change.did] ??= { count: 0, items: [] }; group.count++; if (group.items.length < 2) group.items.push(change); }
  return { ...panelPass(pass), own: true, groups };
}

/** The answer to one GET of the rules window. */
export function rolePanelAnswer(view: SampleView, request: Request | string, page = PAGE): Response {
  const query = new URL(typeof request === "string" ? request : request.url, "http://localhost").searchParams;
  const kind = query.get("panel"), target = query.get("target") ?? "", cursor = query.get("cursor"), only = query.get("only");
  const scope = view.scopes.find(candidate => candidate.scope === target);
  const paged = <T>(items: T[], stamp = "") => {
    const [held, at] = cursor ? cursor.split("_") : [stamp, "0"], from = Number(at);
    if (held !== stamp) return null;
    return { items: items.slice(from, from + page), next: from + page < items.length ? `${stamp}_${from + page}` : null };
  };
  const send = (body: object | null) => body ? Response.json(body) : Response.json({}, { status: 400 });
  const { curation } = view, passes = (curation?.passes ?? []).map(panelPass);
  if (kind === "overview") {
    const overview: RoleMemoryPanelView = { project: view.project, enabled: view.enabled, ...(view.pausedBy ? { pausedBy: view.pausedBy } : {}), scopes: panelScopes(view), scopeNext: null, numbers: numbersOf(view),
      curation: { lastAt: curation?.lastAt ?? null, passes: passes.slice(0, page), next: passes.length > page ? `_${page}` : null, nextAt: curation?.nextAt ?? null, running: !!view.running } };
    return send(overview);
  }
  if (kind === "schedule") return send({ nextAt: curation?.nextAt ?? null });
  if (kind === "passes") return send(paged(passes));
  if (kind === "active" && scope) {
    const found = paged(scope.active.map(rule => panelRuleOf(rule, view)).reverse(), String(scope.revision));
    return send(found && { ...found, count: scope.active.length, revision: scope.revision, ...(cursor ? {} : { chars: scope.chars }) });
  }
  if (kind === "left" && scope) return send(paged(scope.left.map(rule => panelRuleOf(rule, view))));
  if (kind === "rules") {
    const since = weekOf(view), order = query.get("order") ?? "newest", words = (query.get("q") ?? "").toLocaleLowerCase().split(/\s+/u).filter(Boolean);
    const at = ({ rule }: PanelLocatedRule) => order === "left" ? leftAt(rule) : rule.createdAt;
    const found = located(view, query.get("list") === "removed" ? "left" : "active").filter(({ scope, rule }) => (!target || scope === target)
      && (only === "new" ? isNew(rule, since) : only === "reworded" ? isReworded(rule, since) : only === "marked" ? !!rule.mark : true)
      && words.every(word => `${rule.rule}\n${rule.why}\n${rule.id}`.toLocaleLowerCase().includes(word)))
      .sort((a, b) => (at(a).localeCompare(at(b)) || a.rule.id.localeCompare(b.rule.id)) * (order === "oldest" ? 1 : -1));
    const answer = paged(found);
    return send(answer && { ...answer, ...(words.length ? { matches: found.length - Number(cursor?.slice(1) ?? 0), complete: true } : {}) });
  }
  if (kind === "changes") return send(paged(changesOf(view, only)));
  if (kind === "run") { const changes = view.runs?.[target] ?? [], answer = paged(changes); return send(answer && { ...answer, count: changes.length }); }
  if (kind === "versions") return send(paged(view.scopes.flatMap(held => [...held.active, ...held.left]).find(rule => rule.id === target)?.versions?.slice().reverse() ?? []));
  if (kind === "rule") {
    const items: PanelLocatedRule[] = target.split(",").flatMap(id => view.scopes.flatMap(held => [...held.active, ...held.left].filter(rule => rule.id === id).map(rule => ({ scope: held.scope, rule: panelRuleOf(rule, view) }))));
    return send({ items, next: null });
  }
  return send(null);
}

/** What the server holds after a press. */
export function pressedView<V extends RoleMemoryProjectView>(view: V, action: string, id: string, at = "2026-10-16T12:00:00.000Z"): V {
  if (action === "revert-pass") return { ...view, curation: view.curation && { ...view.curation, passes: view.curation.passes.map(pass => pass.id === id ? { ...pass, revertedAt: at } : pass) } };
  return { ...view, scopes: view.scopes.map(scope => {
    const active = scope.active.find(rule => rule.id === id), left = scope.left.find(rule => rule.id === id);
    const revision = scope.revision + 1;
    if (action === "delete" && active) return { ...scope, revision, active: scope.active.filter(rule => rule !== active), left: [{ ...active, state: "archived", reason: "deleted", changedAt: at, removed: { at, by: "operator" } }, ...scope.left] };
    if (action === "restore" && left) {
      const { reason: _reason, removed: _removed, ...kept } = left as SampleRule;
      return { ...scope, revision, left: scope.left.filter(rule => rule !== left), active: [...scope.active, { ...kept, state: "active", changedAt: at }] };
    }
    const owner = action === "revert" ? scope.active.find(rule => rule.versions?.some(version => version.id === id)) : undefined;
    const version = owner?.versions?.find(candidate => candidate.id === id);
    return version ? { ...scope, revision, active: scope.active.map(rule => rule === owner ? { ...rule, rule: version.rule, why: version.why, hints: version.hints, changedAt: at, revisedBy: { by: "operator", at }, versions: rule.versions!.filter(other => other !== version) } : rule) } : scope;
  }) };
}
