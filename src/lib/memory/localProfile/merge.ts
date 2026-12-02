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
  deferredImports?: readonly string[];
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
  // A fetched folder can enter Base before this machine can import it.
  // Its first mapped copy is still an incoming addition.
  const previouslyDeferred = new Set(options.deferredImports);
  const deferredImports: string[] = [];
  const effective = new Map<string, ProfileRule | undefined>();
  const curatorResolved = new Set<string>();
  for (const id of [...new Set([...base.keys(), ...here.keys(), ...remote.keys()])].sort()) {
    const left = here.get(id), right = remote.get(id);
    const wasDeferred = previouslyDeferred.has(id);
    const before = wasDeferred ? undefined : base.get(id);
    const waiting = mapping.waiting(right);
    if (waiting || mapping.waiting(before)) pinned.add(id);
    if (pinned.has(id)) {
      if (right && !left && (wasDeferred || (waiting && !before))) deferredImports.push(id);
      continue;
    }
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
      curatorResolved.add(id);
      result = right;
    } else {
      conflict(id, id);
      continue;
    }
    effective.set(id, result);
  }

  const byText = new Map<string, ProfileRule[]>();
  for (const [id, row] of effective) {
    if (!row || !remote.has(id)) continue;
    const key = canonicalRuleText(row.rule);
    const group = byText.get(key) ?? [];
    group.push(row);
    byText.set(key, group);
  }
  // Additional local copies must also wait when the survivor is pinned by
  // a level conflict. Reconsider them once the owner chooses a level.
  const waitingWords = new Set(conflicts.flatMap(c => c.id !== c.localId && c.remote ? [canonicalRuleText(c.remote.rule)] : []));
  const duplicates = new Map<string, string>();
  for (const id of [...here.keys()].sort()) {
    if (pinned.has(id) || base.has(id) || remote.has(id)) continue;
    const row = here.get(id)!;
    const wording = canonicalRuleText(row.rule);
    const matches = byText.get(wording)?.filter(other => !pinned.has(other.id) && options.keptBoth?.[id] !== other.id);
    const sameLevel = matches?.find(other => mapping.storeScope(other.scope) === mapping.storeScope(row.scope));
    if (sameLevel) {
      duplicates.set(id, sameLevel.id);
      pinned.add(id);
    } else {
      const incoming = matches?.[0];
      if (incoming) {
        conflict(incoming.id, id);
        waitingWords.add(wording);
      } else if (waitingWords.has(wording)) pinned.add(id);
    }
  }
  for (const [id, result] of effective) {
    if (pinned.has(id)) continue;
    const left = here.get(id);
    if (curatorResolved.has(id)) automatic.push(id);
    if (result) tree.set(id, result);
    else tree.delete(id);
    if (!identical(left, result)) {
      if (result) changes.push({ kind: "put", row: { ...result, scope: mapping.storeScope(result.scope) } });
      else changes.push({ kind: "archive", id });
    }
  }
  for (const [id, into] of duplicates) {
    // A later level conflict can pin the proposed survivor before it arrives.
    if (!pinned.has(into)) changes.push({ kind: "merge", id, into });
  }
  return { tree, changes, conflicts, automatic, deferredImports };
}
