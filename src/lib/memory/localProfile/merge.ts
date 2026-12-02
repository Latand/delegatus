import { canonicalRuleText, sameRule } from "../roleConsolidate";
import { scopeProject } from "../roleScopes";
import type { ProfileRule } from "./format";

export type RuleTree = ReadonlyMap<string, ProfileRule>;
export interface Conflict {
  kind: "conflict";
  id: string; // The id already in the shared tree.
  localId: string;
  local: ProfileRule | null;
  remote: ProfileRule | null;
  reason: "wording" | "level" | "removal";
}
export type Change =
  | { kind: "put"; row: ProfileRule; copyOf?: string }
  | { kind: "archive"; id: string }
  | { kind: "merge"; id: string; into: string };
export interface MergeOptions {
  excluded?: readonly string[];
  heldBack?: readonly string[];
  conflicts?: readonly Conflict[];
  keptBoth?: Readonly<Record<string, string>>;
  curatorWording?: ReadonlySet<string>;
  afterFirstMerge?: boolean;
  folderMap?: Readonly<Record<string, string>>;
  localFolders?: ReadonlySet<string>;
  canonicalProject?: (key: string) => string;
}

function replaceProject(scope: string, key: string) {
  const parts = scope.split(":");
  parts[1] = key;
  return parts.join(":");
}

export function projectMapping(options: MergeOptions) {
  const canonical = options.canonicalProject ?? (key => key);
  const folders = options.folderMap ?? {};
  const reverse = new Map<string, string>();
  for (const source of Object.keys(folders).sort()) {
    const target = canonical(folders[source]);
    if (!reverse.has(target)) reverse.set(target, source);
  }
  const resolve = (key: string) => canonical(folders[key] ?? key);
  return {
    waiting(row?: ProfileRule) {
      const key = row && scopeProject(row.scope);
      return !!key && key.startsWith("dir-") && !folders[key] && canonical(key) === key && !options.localFolders?.has(key);
    },
    storeScope(scope: string) {
      const key = scopeProject(scope);
      return key ? replaceProject(scope, resolve(key)) : scope;
    },
    treeScope(scope: string, prior?: ProfileRule) {
      const key = scopeProject(scope);
      if (!key) return scope;
      const original = prior && scopeProject(prior.scope);
      const mapped = original && resolve(original) === canonical(key) ? original : reverse.get(canonical(key)) ?? key;
      return replaceProject(scope, mapped);
    },
  };
}

function equivalent(a?: ProfileRule, b?: ProfileRule) {
  return a && b ? a.scope === b.scope && sameRule(a.rule, b.rule) : a === b;
}
function identical(a?: ProfileRule, b?: ProfileRule) {
  return equivalent(a, b) && a?.why === b?.why;
}

/** Inputs and output use S1 rule files keyed by id. Only Here uses store-side
 * project keys. Transport owns commit construction and ref comparison. */
export function planProfileMerge(base: RuleTree, local: RuleTree, remote: RuleTree, options: MergeOptions = {}) {
  const mapping = projectMapping(options);
  const here = new Map([...local].map(([id, row]) => [id, { ...row, scope: mapping.treeScope(row.scope, base.get(id)) }]));
  const tree = new Map(remote);
  const changes: Change[] = [];
  const conflicts: Conflict[] = [];
  const automatic: string[] = [];
  const pinned = new Set([...(options.excluded ?? []), ...(options.heldBack ?? [])]);
  const conflict = (id: string, localId: string) => {
    const left = here.get(localId);
    const right = remote.get(id);
    conflicts.push({ kind: "conflict", id, localId, local: left ?? null, remote: right ?? null,
      reason: !left || !right ? "removal" : left.scope !== right.scope ? "level" : "wording" });
    pinned.add(id);
    pinned.add(localId);
  };
  for (const open of options.conflicts ?? []) conflict(open.id, open.localId);
  for (const id of new Set([...base.keys(), ...remote.keys()])) {
    if (mapping.waiting(remote.get(id)) || mapping.waiting(base.get(id))) pinned.add(id);
  }

  // A newly learned local id can meet a different id already in the tree.
  // Index the exact store comparison once, preserving deterministic tie order.
  const byText = new Map<string, ProfileRule[]>();
  for (const id of [...remote.keys()].sort()) {
    if (pinned.has(id)) continue;
    const row = remote.get(id)!;
    if (here.has(id) && !identical(here.get(id), row) || base.has(id) && !here.has(id)) continue;
    const key = canonicalRuleText(row.rule);
    const group = byText.get(key) ?? [];
    group.push(row);
    byText.set(key, group);
  }
  for (const id of [...here.keys()].sort()) {
    if (pinned.has(id) || base.has(id) || remote.has(id)) continue;
    const row = here.get(id)!;
    const matches = byText.get(canonicalRuleText(row.rule))?.filter(other => !pinned.has(other.id) && options.keptBoth?.[id] !== other.id);
    const sameLevel = matches?.find(other => mapping.storeScope(other.scope) === mapping.storeScope(row.scope));
    if (sameLevel) {
      changes.push({ kind: "merge", id, into: sameLevel.id });
      pinned.add(id);
    } else {
      const incoming = matches?.[0];
      if (incoming) conflict(incoming.id, id);
    }
  }
  const apply = (row: ProfileRule) => changes.push({ kind: "put", row: { ...row, scope: mapping.storeScope(row.scope) } });
  for (const id of [...new Set([...base.keys(), ...here.keys(), ...remote.keys()])].sort()) {
    if (pinned.has(id)) continue;
    const before = base.get(id), left = here.get(id), right = remote.get(id);
    let result: ProfileRule | undefined;
    if (identical(left, right)) result = right;
    else if (identical(left, before)) result = right;
    else if (identical(right, before)) result = left;
    else if (left && right && (equivalent(left, right) || equivalent(left, before) || equivalent(right, before))) {
      // Wording/level and why are independent. Remote wins concurrent reasons.
      const content = equivalent(right, before) && !equivalent(left, right) ? left : right;
      result = { ...content, why: right.why === before?.why ? left.why : right.why };
    } else if (left && right && left.scope === right.scope
      && options.afterFirstMerge && options.curatorWording?.has(id)) {
      automatic.push(id);
      result = right;
    } else {
      conflict(id, id);
      continue;
    }
    if (result) tree.set(id, result);
    else tree.delete(id);
    if (!identical(left, result)) {
      if (result) apply(result);
      else changes.push({ kind: "archive", id });
    }
  }
  return { tree, changes, conflicts, automatic };
}
