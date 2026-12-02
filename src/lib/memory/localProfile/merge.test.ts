import { expect, test } from "bun:test";
import type { ProfileRule } from "./format";
import { planProfileMerge, type Conflict, type MergeOptions } from "./merge";

const id = "r_0000000000000001";
const row = (rule: string, scope = "machine"): ProfileRule => ({ id, scope, rule, why: "The tray marks each tile position." });
const tree = (rule: string | null) => new Map<string, ProfileRule>(rule === null ? [] : [[id, row(rule)]]);
const x = "Place the tile on the blue tray.", y = "Place the tile on the red tray.", z = "Place the tile on the violet tray.";
type Case = [string, string | null, string | null, string | null, string | null, "none" | "put" | "archive" | "conflict"];
const cases: Case[] = [
  ["local addition", null, x, null, x, "none"],
  ["remote addition", null, null, x, x, "put"],
  ["equal additions", null, x, x, x, "none"],
  ["concurrent additions", null, x, y, y, "conflict"],
  ["remote rewrite", x, x, y, y, "put"],
  ["local rewrite", x, y, x, y, "none"],
  ["matching rewrites", x, y, y, y, "none"],
  ["conflicting rewrites", x, y, z, z, "conflict"],
  ["local removal", x, null, x, null, "none"],
  ["remote removal", x, x, null, null, "archive"],
  ["local removal and remote edit", x, null, y, y, "conflict"],
  ["local edit and remote removal", x, y, null, null, "conflict"],
  ["both removed", x, null, null, null, "none"],
];
test.each(cases)("%s", (_name, base, here, remote, result, action) => {
  const plan = planProfileMerge(tree(base), tree(here), tree(remote));
  expect(plan.tree).toEqual(tree(result));
  expect(plan.changes).toEqual(action === "put" ? [{ kind: "put", row: row(result!) }] : action === "archive" ? [{ kind: "archive", id }] : []);
  expect(plan.conflicts.map(c => [c.local?.rule ?? null, c.remote?.rule ?? null])).toEqual(action === "conflict" ? [[here, remote]] : []);
});

test.each(["excluded", "heldBack", "conflicts"] as const)("%s pins a remote edit and a later deletion", kind => {
  const open: Conflict = { kind: "conflict", id, localId: id, remoteAtLocalId: null, reason: "wording", local: row(y), remote: row(x) };
  const options: MergeOptions = kind === "conflicts" ? { conflicts: [open] } : { [kind]: [id] };
  for (const remote of [z, null]) {
    const plan = planProfileMerge(tree(x), tree(y), tree(remote), options);
    expect(plan.tree).toEqual(tree(remote));
    expect(plan.changes).toEqual([]);
    expect(plan.conflicts).toHaveLength(kind === "conflicts" ? 1 : 0);
    if (kind === "conflicts") expect(plan.conflicts[0]).toMatchObject({ local: row(y), remote: remote ? row(remote) : null });
  }
});

test("uses the store duplicate comparison and merges independent reasons", () => {
  const base = tree(x);
  const local = new Map([[id, { ...row(x.toUpperCase()), why: "Local explanation." }]]);
  for (const [reason, expected] of [[row(x).why, "Local explanation."], ["Remote explanation.", "Remote explanation."]]) {
    const plan = planProfileMerge(base, local, new Map([[id, { ...row(y), why: reason }]]));
    expect(plan.conflicts).toEqual([]);
    expect(plan.tree.get(id)).toEqual({ ...row(y), why: expected });
    expect(plan.changes).toEqual([{ kind: "put", row: plan.tree.get(id)! }]);
  }
});

test("same wording under different ids merges at one level and waits across levels", () => {
  const other = "r_0000000000000002";
  for (const scope of ["machine", "role:*:builder"]) {
    const remote = { ...row(x.toUpperCase(), scope), id: other };
    const plan = planProfileMerge(tree(null), tree(x), new Map([[other, remote]]));
    expect(plan.tree).toEqual(new Map([[other, remote]]));
    if (scope === "machine") {
      expect(plan.changes).toContainEqual({ kind: "merge", id, into: other });
      expect(plan.changes).toContainEqual({ kind: "put", row: remote });
    } else {
      expect(plan.changes).toEqual([]);
      expect(plan.conflicts).toEqual([{ kind: "conflict", id: other, localId: id, remoteAtLocalId: null, reason: "level", local: row(x), remote }]);
    }
  }
});

test.each(["folder", "alias"])("a %s key survives an edit and three idle syncs on either side", kind => {
  const old = (kind === "alias" ? "repo-" : "dir-") + "a".repeat(32);
  const target = "repo-" + "b".repeat(32);
  const options: MergeOptions = kind === "alias" ? { canonicalProject: key => key === old ? target : key } : { folderMap: { [old]: target } };
  const original = new Map([[id, row(x, "role:" + old + ":builder")]]);
  const local = new Map([[id, row(y, "role:" + target + ":builder")]]);
  const shared = new Map([[id, row(y, "role:" + old + ":builder")]]);
  const edited = planProfileMerge(original, local, original, options);
  expect(edited.tree).toEqual(shared);
  expect(edited.changes).toEqual([]);
  for (let i = 0; i < 3; i++) {
    for (const plan of [planProfileMerge(shared, local, shared, options),
      planProfileMerge(shared, shared, shared, { localFolders: new Set([old]) })]) {
      expect(plan.tree).toEqual(shared);
      expect(plan.changes).toEqual([]);
      expect(plan.conflicts).toEqual([]);
    }
  }
  if (kind === "folder") {
    expect(planProfileMerge(tree(null), local, tree(null), options).tree).toEqual(shared);
    expect(planProfileMerge(original, tree(null), shared)).toMatchObject({ tree: shared, changes: [], conflicts: [] });
    expect(planProfileMerge(original, original, shared, { localFolders: new Set([old]) }).changes).toEqual([{ kind: "put", row: shared.get(id)! }]);
  }
});
