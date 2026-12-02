import fs from "node:fs";
import path from "node:path";
import { expect, spyOn, test } from "bun:test";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { applyCuration } from "../curation/apply";
import { claimPass } from "../curation/store";
import { learnedRulesForLaunchProfile } from "../roleLaunch";
import { deleteRule, leaveSeatLessons, lessonKnownValuesFile, revertRule, roleMemoryCollection } from "../roleStore";
import type { ProfileRule } from "./format";
import { example, inProfileInstall, now, seed } from "./install.fixture";
import { bindings, createProfile, getBinding } from "./service";
import { applyProfileMerge, confirmProfilePush, previewProfileMerge, profileConflicts, resolveProfileConflict } from "./sync";

const ref = (n: number) => n.toString(16).padStart(40, "0");
const original = example(1, "machine");
const localText = "Arrange the striped tiles in separate trays.";
const remoteText = "Arrange the round tiles in matching pairs.";
const tree = (...rows: ProfileRule[]) => new Map(rows.map(({ id, scope, rule, why }) => [id, { id, scope, rule, why }]));
const snapshot = (ref: string, ...rows: ProfileRule[]) => ({ ref, rules: tree(...rows) });
const stored = (id = original.id) => {
  const row = roleMemoryCollection()?.get("r:" + id);
  if (row?.kind !== "rule") throw new Error("missing fixture rule");
  return row;
};
const scope = (key = "machine") => {
  const row = roleMemoryCollection()?.get("s:" + key);
  if (row?.kind !== "scope") throw new Error("missing fixture scope");
  return row;
};
async function start() {
  seed([original]);
  return snapshot((await createProfile("Tiles", "en", [])).profile!.base!, original);
}
async function reviewed(base: ReturnType<typeof snapshot>, remote: ReturnType<typeof snapshot>) {
  const input = { base, remote };
  return applyProfileMerge(input, (await previewProfileMerge(input)).review);
}

test.each(["local", "remote", "both", "keep", "delete"] as const)("waiting for the owner to choose %s", choice => inProfileInstall(async () => {
  const base = await start();
  const removal = choice === "keep" || choice === "delete";
  const remote = snapshot(ref(2), { ...original, rule: remoteText });
  if (removal) deleteRule(original.id, now);
  else roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, rule: localText }));
  const added = example(2, "role:*:builder");
  remote.rules.set(added.id, tree(added).get(added.id)!);
  const waiting = await reviewed(base, remote);
  expect(waiting.tree).toEqual(remote.rules);
  expect(waiting.record.conflicts).toEqual([original.id]);
  expect(stored(added.id).state).toBe("active");
  await confirmProfilePush(waiting.record.id, remote.ref);
  const unchanged = stored();
  const revision = roleMemoryCollection()!.revision();
  for (let i = 0; i < 2; i++) {
    const next = await applyProfileMerge({ base: remote, remote });
    expect(next.tree).toEqual(remote.rules);
    expect(roleMemoryCollection()!.revision()).toBe(revision);
    expect(stored()).toEqual(unchanged);
    expect(await profileConflicts()).toHaveLength(1);
  }
  const [open] = await profileConflicts();
  await expect(resolveProfileConflict(open.id, choice, "obsolete")).rejects.toThrow("review_changed");
  await resolveProfileConflict(open.id, choice, open.review);
  expect(await profileConflicts()).toEqual([]);
  const resolved = await applyProfileMerge({ base: remote, remote });
  const values = [...resolved.tree.values()].map(row => row.rule);
  expect(values.includes(remoteText)).toBe(["remote", "both", "keep"].includes(choice));
  expect(values.includes(localText)).toBe(["local", "both"].includes(choice));
  expect(resolved.tree.has(open.id)).toBe(choice !== "delete");
  if (choice === "remote" || choice === "both") expect(stored(stored().versions!.at(-1)!).rule).toBe(localText);

  // Replay the actual shared trees at a second install. Its first two pulls
  // see the waiting copy. Only the pull after resolution changes its rows.
  await inProfileInstall(async () => {
    seed([...remote.rules.values()].map((row, i) => ({ ...example(i + 1, row.scope), ...row })));
    const peer = (await createProfile("Peer tiles", "en", [])).profile!;
    await reviewed({ ref: peer.base!, rules: remote.rules }, remote);
    const revision = roleMemoryCollection()!.revision();
    for (let i = 0; i < 2; i++) expect((await applyProfileMerge({ base: remote, remote })).tree).toEqual(remote.rules);
    expect(roleMemoryCollection()!.revision()).toBe(revision);
    expect(stored().rule).toBe(remoteText);
    await reviewed(remote, { ref: ref(3), rules: resolved.tree });
    for (const row of resolved.tree.values()) expect(stored(row.id)).toMatchObject({ rule: row.rule, scope: row.scope, state: "active" });
    if (choice === "delete") expect(stored().state).toBe("archived");
  });
}), 60_000);

test("a queued conflict refreshes both sides and holds its pin through a remote deletion", () => inProfileInstall(async () => {
  const base = await start();
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, rule: localText }));
  const remote = snapshot(ref(2), { ...original, rule: remoteText });
  await reviewed(base, remote);
  const [old] = await profileConflicts();
  const changed = "Sort each set of tiles by its shape.";
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...stored(), rule: changed }));
  const removed = snapshot(ref(3));
  expect((await applyProfileMerge({ base: remote, remote: removed })).tree.size).toBe(0);
  const [open] = await profileConflicts();
  expect(open).toMatchObject({ local: { rule: changed }, remote: null, reason: "removal" });
  await expect(resolveProfileConflict(open.id, "delete", old.review)).rejects.toThrow("review_changed");
  await expect(resolveProfileConflict(open.id, "both", open.review)).rejects.toThrow("invalid_choice");
  await resolveProfileConflict(open.id, "keep", open.review);
  expect((await applyProfileMerge({ base: removed, remote: removed })).tree.get(open.id)?.rule).toBe(changed);
}));

test.each([false, true])("re-merge after a rejected push, fresh process %p", fresh => inProfileInstall(async () => {
  const base = await start();
  const added = example(2, "machine");
  const fetched = snapshot(ref(2), original, added);
  const local = { ...original, rule: localText };
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put(local));
  const pending = await reviewed(base, fetched);
  expect(pending.tree).toEqual(tree(local, added));
  expect((await getBinding()).pendingPush).toBe(true);
  expect((await getBinding()).base).toBe(fetched.ref);
  expect(stored(added.id).state).toBe("active");
  const remote = snapshot(ref(3), original);
  if (fresh) {
    const script = `import { applyProfileMerge } from ${JSON.stringify(path.join(import.meta.dir, "sync.ts"))};
      const result = await applyProfileMerge({base:{ref:${JSON.stringify(fetched.ref)},rules:new Map(${JSON.stringify([...fetched.rules])})},
        remote:{ref:${JSON.stringify(remote.ref)},rules:new Map(${JSON.stringify([...remote.rules])})}});
      console.log(JSON.stringify([...result.tree]));`;
    const child = Bun.spawnSync([process.execPath, "-e", script], { timeout: 30_000, stdout: "pipe", stderr: "pipe" });
    expect({ exit: child.exitCode, stderr: child.exitCode ? child.stderr.toString() : "" }).toEqual({ exit: 0, stderr: "" });
    expect(new Map(JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!))).toEqual(tree(local));
  } else {
    await expect(applyProfileMerge({ base, remote })).rejects.toThrow("base_changed");
    const retry = await applyProfileMerge({ base: fetched, remote });
    expect(retry.tree).toEqual(tree(local));
    expect(retry.record.conflicts).toEqual([]);
    await confirmProfilePush(retry.record.id, ref(4));
    await confirmProfilePush(retry.record.id, ref(4));
    expect(await getBinding()).toMatchObject({ base: ref(4), pendingPush: false });
  }
  expect(stored(added.id)).toMatchObject({ state: "archived", reason: "profile" });
}), 60_000);

test("a real curator rewrite is eligible only after the first reviewed apply", () => inProfileInstall(async root => {
  const base = await start();
  const pass = claimPass({ project: "tiles", repoDir: root, now: Date.parse(now) })!;
  applyCuration(pass, { scopes: [{ scope: "machine", revision: scope().revision, order: [original.id] }],
    rewrite: [{ id: original.id, rule: localText, note: "Specify the tray arrangement." }] }, now);
  expect(stored().wordingRevision?.by).toBe("curator");
  const conflict = snapshot(ref(2), { ...original, rule: remoteText });
  expect((await previewProfileMerge({ base, remote: conflict })).conflicts).toHaveLength(1);
  const remote = snapshot(ref(3), original, example(2, "machine"));
  await reviewed(base, remote);
  const snapshotRevision = scope().revision;
  const applied = await applyProfileMerge({ base: remote, remote: conflict });
  expect(applied.record.automatic).toEqual([original.id]);
  expect(applied.record.conflicts).toEqual([]);
  expect(stored().rule).toBe(remoteText);
  const version = stored().versions!.at(-1)!;
  expect(stored(version).rule).toBe(localText);
  expect(() => applyCuration(pass, { scopes: [{ scope: "machine", revision: snapshotRevision, order: [original.id] }] }, now)).toThrow(/revision/u);
  expect(revertRule(version).rule).toBe(localText);
  for (const by of ["operator", "agent"] as const) {
    if (by === "agent") leaveSeatLessons({ lessons: [], source: { origin: "seat", roleId: "orchestrator", project: "tiles",
      fixRound: false, conversationId: "tile-seat" }, rewrite: { id: original.id, rule: "Sort the striped tiles into the labelled racks.", why: original.why }, now });
    expect(stored().wordingRevision?.by).toBe(by);
    const next = await previewProfileMerge({ base: conflict, remote: snapshot(ref(4), { ...original, rule: "Stack each tile in the tall rack." }) });
    expect(next.conflicts).toHaveLength(1);
    expect(next.automatic).toEqual([]);
  }
}));

test("sync history preserves placement, known values and the first launch block", () => inProfileInstall(async root => {
  const base = await start();
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, curatedAt: now }));
  const launch = { learnedRules: { project: "tiles", roleId: "builder" } };
  const attempt = { engine: "codex" as const, conversationId: "tiles-attempt", cwd: root, home: path.join(root, "engine"),
    nativeMemoryEnabled: false, attempt: { pipelineId: "tiles-lane", stageId: "arrange", attempt: 1 } };
  const first = await learnedRulesForLaunchProfile(launch, attempt);
  expect(first).toContain(original.rule);
  const added = example(2, "machine"), edited = { ...original, rule: remoteText };
  const remote = snapshot(ref(2), edited, added);
  await expect(applyProfileMerge({ base, remote })).rejects.toThrow("review_required");
  const { record } = await reviewed(base, remote);
  expect((await bindings())!.get("sync:" + record.id)).toEqual(record);
  expect(scope().active).toEqual([added.id, original.id]);
  expect(stored().curatedAt).toBe(now);
  expect(scope().history.at(-1)).toMatchObject({ by: "profile", pass: record.id, created: [added.id],
    prior: [{ id: original.id, version: stored().versions!.at(-1) }], before: [original.id] });
  expect(await learnedRulesForLaunchProfile(launch, attempt)).toBe(first);
  const values = fs.readFileSync(lessonKnownValuesFile(), "utf8").split("\n");
  for (const row of [original, edited, added]) for (const value of [row.rule, row.why]) expect(values).toContain(value);
}));

test("duplicate lineage, level conflicts and rejected stale reviews", () => inProfileInstall(async () => {
  const base = await start();
  const duplicate = { ...example(2, "machine"), rule: localText };
  const level = { ...example(3, "machine"), rule: remoteText };
  roleMemoryCollection()!.boundedPatch(3, tx => {
    tx.put(duplicate); tx.put(level); tx.put({ ...scope(), active: [original.id, duplicate.id, level.id], revision: 2 });
  });
  const winner = { ...example(4, "machine"), rule: localText };
  const other = { ...example(5, "role:*:builder"), rule: remoteText };
  const remote = snapshot(ref(2), original, winner, other);
  const preview = await previewProfileMerge({ base, remote });
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, curatedAt: now }));
  await expect(applyProfileMerge({ base, remote }, preview.review)).rejects.toThrow("review_changed");
  expect((await getBinding()).base).toBe(base.ref);
  const result = await reviewed(base, remote);
  expect(result.tree).toEqual(remote.rules);
  expect(stored(duplicate.id)).toMatchObject({ state: "merged", mergedInto: winner.id });
  expect(stored(winner.id).mergedFrom).toEqual([duplicate.id]);
  const [open] = await profileConflicts();
  expect(open).toMatchObject({ reason: "level", localId: level.id, id: other.id });
  await resolveProfileConflict(open.id, "local", open.review);
  const next = await applyProfileMerge({ base: remote, remote });
  expect(next.tree.get(other.id)?.scope).toBe("machine");
  expect(next.tree.has(level.id)).toBe(false);
}));

test.each(["folder", "alias"] as const)("applies a %s under its local key and exports the edit under its original key", kind => inProfileInstall(async () => {
  const base = await start();
  const source = (kind === "folder" ? "dir-" : "repo-") + "c".repeat(32);
  const target = "repo-" + "d".repeat(32);
  if (kind === "alias") expect(persistProjectAliases([{ source, target, displayName: "Tile project" }])).toBe(true);
  else {
    const binding = await getBinding();
    (await bindings())!.boundedPatch(1, tx => tx.put({ ...binding, folderMap: { [source]: target } }));
  }
  const incoming = example(2, "role:" + source + ":builder");
  const shared = snapshot(ref(2), original, incoming);
  await reviewed(base, shared);
  expect(stored(incoming.id).scope).toBe("role:" + target + ":builder");
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...stored(incoming.id), rule: localText }));
  const edits = await applyProfileMerge({ base: shared, remote: shared });
  expect(edits.tree.get(incoming.id)).toEqual({ ...shared.rules.get(incoming.id)!, rule: localText });
  await confirmProfilePush(edits.record.id, ref(3));
  const agreed = { ref: ref(3), rules: edits.tree };
  const version = roleMemoryCollection()!.revision();
  for (let i = 0; i < 3; i++) {
    const idle = await applyProfileMerge({ base: agreed, remote: agreed });
    expect(idle.tree).toEqual(agreed.rules);
    expect(idle.record.conflicts).toEqual([]);
    expect(roleMemoryCollection()!.revision()).toBe(version);
  }
}));

test("a refused commit rolls back the binding, history, queue and all rule writes together", () => inProfileInstall(async () => {
  const base = await start();
  const remote = snapshot(ref(2), { ...original, rule: remoteText }, example(2, "machine"));
  const input = { base, remote };
  const preview = await previewProfileMerge(input), before = await getBinding();
  const revision = roleMemoryCollection()!.revision();
  const commit = SqliteStateCollection.commitPatchesSync;
  const interrupt = spyOn(SqliteStateCollection, "commitPatchesSync").mockImplementationOnce((patches, options) =>
    commit(patches, { ...options, beforeCommit: () => { throw new Error("fixture interrupted commit"); } }));
  try { await expect(applyProfileMerge(input, preview.review)).rejects.toThrow(/interrupted commit/u); }
  finally { interrupt.mockRestore(); }
  expect(await getBinding()).toEqual(before);
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  expect(scope().history).toEqual([]);
  expect(stored()).toEqual(original);
  expect(await profileConflicts()).toEqual([]);
  expect((await applyProfileMerge(input, preview.review)).tree).toEqual(remote.rules);
}));

test("measure apply on the design census", () => inProfileInstall(async () => {
  const roles = ["builder", "architect", "merger", "deployer"];
  const active = Array.from({ length: 596 }, (_, i) => {
    const key = (i % 22 < 15 ? "repo-" : "dir-") + (i % 22).toString(16).padStart(32, "0");
    const scope = i < 53 ? "machine" : i < 188 ? "role:*:" + roles[i % 4] : i < 471 ? "role:" + key + ":" + roles[i % 4] : "project:" + key;
    const row = example(i, scope);
    return { ...row, rule: row.rule.padEnd(259, "a"), why: row.why.padEnd(119, "b") };
  });
  seed(active, 2800);
  const base = snapshot((await createProfile("Census", "en", [])).profile!.base!, ...active);
  const remote = snapshot(ref(2), ...active.map(row => ({ ...row, why: row.why + "." })));
  const preview = await previewProfileMerge({ base, remote });
  const start = performance.now();
  const applied = await applyProfileMerge({ base, remote }, preview.review);
  const elapsed = performance.now() - start;
  expect(applied.tree).toEqual(remote.rules);
  const rewrites = applied.record.scopes.flatMap(key => scope(key).history.at(-1)?.rewritten ?? []);
  expect(new Set(rewrites.map(row => row.id)).size).toBe(596);
  const metric = `Profile apply for 596 rewrites, 320 scopes and 2,800 prior versions took ${elapsed.toFixed(1)} ms including planning, commit and known-values refresh.`;
  console.info(metric);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, metric + "\n");
}), 120_000);
