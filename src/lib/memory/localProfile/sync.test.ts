import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { sqliteRuntimeVersion } from "@/lib/state/schemaCompatibility";
import { SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { applyCuration } from "../curation/apply";
import { claimPass } from "../curation/store";
import { learnedRulesForLaunchProfile } from "../roleLaunch";
import { readRoleMemoryPanel } from "../rolePanel";
import { citedRuleForOperator, deleteRule, leaveSeatLessons, lessonKnownValuesFile, projectView, refreshLessonKnownValues, revertRule, roleMemoryCollection } from "../roleStore";
import { ruleWordingHash, storedProfileReviewTexts } from "../roleViewSource";
import { PROFILE_REF, type ProfileRule } from "./format";
import { example, inProfileInstall, now, seed } from "./install.fixture";
import { ProfileRepository } from "./repository";
import { bindings, createProfile, exportProfile, getBinding, profileHistory, profilePanel, recordChanges, setExclusion } from "./service";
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

// Mutate a real writer's JSON. Compare both collections while the damaged
// bytes are still present, then restore the fixture for the next independent case.
async function withDamagedRow(key: string, field: string, value: unknown, check: (db: Database) => Promise<void>) {
  const store = (await bindings())!;
  const db = new Database(store.filename);
  try {
    const match = " WHERE collection = 'memory_profile_sync' AND row_key = ?";
    const saved = db.query<{ value_json: string }, [string]>("SELECT value_json FROM state_rows" + match).get(key)!;
    const update = "UPDATE state_rows SET value_json = ";
    const result = value === undefined
      ? db.query(update + "json_remove(value_json, ?)" + match).run(field, key)
      : db.query(update + "json_set(value_json, ?, json(?))" + match).run(field, JSON.stringify(value), key);
    expect(result.changes).toBe(1);
    const rows = db.query("SELECT collection, row_key, value_json FROM state_rows WHERE collection IN ('role_memory', 'memory_profile_sync') ORDER BY collection, row_key");
    const before = rows.all();
    const revisions = [store.revision(), roleMemoryCollection()!.revision()];
    await check(db);
    expect(rows.all()).toEqual(before);
    expect([store.revision(), roleMemoryCollection()!.revision()]).toEqual(revisions);
    db.query(update + "?" + match).run(saved.value_json, key);
  } finally { db.close(); }
}

test("opening and previewing a local-only profile preserves its binding", () => inProfileInstall(async () => {
  const base = await start();
  const store = (await bindings())!;
  const revision = store.revision();
  const binding = await getBinding();
  expect(binding.lastMerge).toBeUndefined();
  expect(await profileConflicts()).toEqual([]);
  expect((await previewProfileMerge({ base, remote: base })).tree).toEqual(base.rules);
  expect(await getBinding()).toEqual(binding);
  expect(store.revision()).toBe(revision);
}));

test.each([false, true])("a merged base leaves local Git history readable, legacy binding %p", legacy => inProfileInstall(async () => {
  const base = await start();
  const originalHistory = await profileHistory(null);
  const remote = snapshot(ref(2), { ...original, rule: remoteText });
  const { record } = await reviewed(base, remote);
  const pushed = ref(3);
  await confirmProfilePush(record.id, pushed);
  const readHistory = async () => {
    expect((await getBinding()).base).toBe(pushed);
    expect(await profileHistory(null)).toEqual(originalHistory);
    expect((await (await exportProfile()).arrayBuffer()).byteLength).toBeGreaterThan(0);
    await expect(recordChanges()).rejects.toThrow("shared_sync_required");
  };
  if (legacy) await withDamagedRow("binding", "$.localHead", undefined, readHistory);
  else await readHistory();
}));

async function interruptedLegacyMerge() {
  const base = await start();
  const changed = { ...original, why: "The second tray has a square mark." };
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put(changed));
  // Stop the real writer after it has saved the binding and pack, before any
  // objects from the accepted commit have reached the local repository.
  const settle = ProfileRepository.prototype.settle;
  const interrupted = spyOn(ProfileRepository.prototype, "settle")
    .mockImplementationOnce(function (this: ProfileRepository, ...args) { return settle.apply(this, args); })
    .mockRejectedValueOnce(new Error("interrupted"));
  try { await expect(recordChanges()).rejects.toThrow("interrupted"); }
  finally { interrupted.mockRestore(); }
  const accepted = await getBinding();
  const head = accepted.localHead!;
  expect(head).not.toBe(base.ref);
  expect(accepted.parent).toBe(base.ref);
  const local = snapshot(head, changed);
  const shared = snapshot(ref(2), changed);
  const { record } = await applyProfileMerge({ base: local, remote: shared });
  expect(record).toMatchObject({ scopes: [], automatic: [], conflicts: [] });
  // On a shared-base advance the former S3 writer saved the prior base as
  // parent and omitted localHead. Before this apply that base was the pack tip.
  expect(record.base).toBe(head);
  const repo = new ProfileRepository(accepted.profileId);
  const git = (...args: string[]) => execFileSync("git", ["--git-dir", repo.directory, ...args], { encoding: "utf8" }).trim();
  expect(git("rev-parse", PROFILE_REF)).toBe(base.ref);
  expect(git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n")).not.toContain(head);
  return { base: base.ref, head, shared: shared.ref, repo, git };
}

function withLegacyParent(parent: string | null, check: (db: Database) => Promise<void>) {
  return withDamagedRow("binding", "$.localHead", undefined, () => withDamagedRow("binding", "$.parent", parent, check));
}

test.each([
  ["history", "local"], ["bundle", "local"],
  ["history", "displaced"], ["bundle", "displaced"],
])("a legacy merge replays an interrupted local commit through %s with a %s parent", (first, savedParent) => inProfileInstall(async root => {
  const { base, head, shared, git } = await interruptedLegacyMerge();
  const parent = savedParent === "local" ? base : head;
  const readBundle = async () => {
    const file = path.join(root, "recovered.bundle");
    fs.writeFileSync(file, Buffer.from(await (await exportProfile()).arrayBuffer()));
    expect(git("bundle", "list-heads", file, PROFILE_REF)).toBe(head + " " + PROFILE_REF);
  };
  const readHistory = async () => {
    expect((await profileHistory(null)).commits.map(commit => commit.commit)).toEqual([head, base]);
  };
  await withLegacyParent(parent, async () => {
    expect(await getBinding()).toMatchObject({ base: shared, localHead: null, parent });
    await (first === "history" ? readHistory() : readBundle());
    expect(git("rev-parse", PROFILE_REF)).toBe(head);
    await readHistory();
    await readBundle();
    expect(await getBinding()).toMatchObject({ base: shared, localHead: null, parent });
  });
}));

test("legacy replay refuses a ref outside the accepted commit's parent transition", () => inProfileInstall(async () => {
  const { base, head, repo, git } = await interruptedLegacyMerge();
  const alternate = await repo.commit(base, new Map([["tiles.md", "An alternate set of tiles.\n"]]), new Set(),
    { added: 1, changed: 0, removed: 0, machine: "Tiles" });
  await repo.settle(alternate.base, base, () => Buffer.from(alternate.pack!, "base64"));
  await withLegacyParent(head, async () => {
    await expect(profileHistory(null)).rejects.toThrow("profile_changed");
    await expect(exportProfile()).rejects.toThrow("profile_changed");
    expect(git("rev-parse", PROFILE_REF)).toBe(alternate.base);
  });
}));

test("legacy replay refuses a ref moved after the head read", () => inProfileInstall(async () => {
  const { base, head, git } = await interruptedLegacyMerge();
  await withLegacyParent(head, async () => {
    const readHead = ProfileRepository.prototype.head;
    const race = spyOn(ProfileRepository.prototype, "head").mockImplementationOnce(async function (this: ProfileRepository) {
      const observed = await readHead.call(this);
      git("update-ref", "-d", PROFILE_REF, base);
      return observed;
    });
    try {
      await expect(profileHistory(null)).rejects.toThrow("profile_changed");
      expect(git("for-each-ref", "--format=%(objectname)", PROFILE_REF)).toBe("");
    } finally { race.mockRestore(); }
  });
}));

test("legacy replay refuses a generation changed during the Git read", () => inProfileInstall(async () => {
  const { base, head, git } = await interruptedLegacyMerge();
  const { generation } = await getBinding();
  await withLegacyParent(head, async db => {
    const change = db.query("UPDATE state_rows SET value_json = json_set(value_json, '$.generation', ?) WHERE collection = 'memory_profile_sync' AND row_key = 'binding'");
    const readHead = ProfileRepository.prototype.head;
    const race = spyOn(ProfileRepository.prototype, "head").mockImplementationOnce(async function (this: ProfileRepository) {
      const head = await readHead.call(this);
      change.run("fixture-new-generation");
      return head;
    });
    try {
      await expect(profileHistory(null)).rejects.toThrow("profile_changed");
      expect(git("rev-parse", PROFILE_REF)).toBe(base);
    } finally {
      race.mockRestore();
      change.run(generation);
    }
  });
}));

test("a local binding with an unrecognized merge field stops before planning", () => inProfileInstall(async () => {
  const base = await start();
  await withDamagedRow("binding", "$.unknownMergeField", [original.id], async () => {
    await expect(getBinding()).rejects.toThrow("corrupt_profile_merge_binding");
    await expect(previewProfileMerge({ base, remote: base })).rejects.toThrow("corrupt_profile_merge_binding");
    await expect(applyProfileMerge({ base, remote: base })).rejects.toThrow("corrupt_profile_merge_binding");
  });
}));

test.each(["missing", "invalid entry"])("a merged binding refuses an exclusion list with %s", problem => inProfileInstall(async () => {
  const base = await start();
  await reviewed(base, base);
  const privateRule = example(2, "machine");
  seed([original, privateRule]);
  await setExclusion(privateRule.id, true);
  const input = { base, remote: base };
  expect((await previewProfileMerge(input)).tree.has(privateRule.id)).toBe(false);
  await withDamagedRow("binding", "$.excluded", problem === "missing" ? undefined : ["invalid-id"], async () => {
    await expect(previewProfileMerge(input)).rejects.toThrow("corrupt_profile_merge_binding");
    await expect(applyProfileMerge(input)).rejects.toThrow("corrupt_profile_merge_binding");
  });
}));

test("a saved wording conflict with a missing remote side refuses listing and deletion", () => inProfileInstall(async () => {
  const base = await start();
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, rule: localText }));
  const remote = snapshot(ref(2), { ...original, rule: remoteText });
  await reviewed(base, remote);
  const [open] = await profileConflicts();
  expect(open.reason).toBe("wording");
  await withDamagedRow("conflict:" + open.id, "$.remote", null, async () => {
    await expect(profileConflicts()).rejects.toThrow("corrupt_profile_conflict");
    await expect(resolveProfileConflict(open.id, "delete", open.review)).rejects.toThrow("corrupt_profile_conflict");
  });
}));

test("a saved cross-ID level conflict refuses local version metadata on the incoming rule", () => inProfileInstall(async () => {
  const base = await start();
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, rule: localText }));
  const incoming = { ...example(2, "role:*:builder"), rule: localText };
  await reviewed(base, snapshot(ref(2), original, incoming));
  const [open] = await profileConflicts();
  expect(open).toMatchObject({ id: incoming.id, localId: original.id, reason: "level" });
  expect(roleMemoryCollection()!.get("r:" + incoming.id)).toBeNull();
  await withDamagedRow("conflict:" + incoming.id, "$.remote.versionOf", original.id, async () => {
    await expect(profileConflicts()).rejects.toThrow("corrupt_profile_conflict");
    await expect(resolveProfileConflict(incoming.id, "remote", open.review)).rejects.toThrow("corrupt_profile_conflict");
  });
}));

test("a merged binding must retain the pending export of a newly included rule", () => inProfileInstall(async () => {
  const privateRule = example(2, "machine");
  seed([original, privateRule]);
  const created = await createProfile("Tiles", "en", [privateRule.id]);
  const base = snapshot(created.profile!.base!, original);
  await reviewed(base, base);
  await setExclusion(privateRule.id, false);
  expect((await getBinding()).pendingIds).toEqual([privateRule.id]);
  const input = { base, remote: base };
  const preview = await previewProfileMerge(input);
  expect(preview.tree.has(privateRule.id)).toBe(true);
  await withDamagedRow("binding", "$.pendingIds", undefined, async () => {
    await expect(previewProfileMerge(input)).rejects.toThrow("corrupt_profile_merge_binding");
    await expect(applyProfileMerge(input, preview.review)).rejects.toThrow("corrupt_profile_merge_binding");
  });
}));

test("a merged binding with an unusable repository ID stops every opener", () => inProfileInstall(async () => {
  const base = await start();
  await reviewed(base, base);
  const input = { base, remote: base };
  await withDamagedRow("binding", "$.profileId", "invalid", async () => {
    await expect(profilePanel()).rejects.toThrow("corrupt_profile_merge_binding");
    await expect(profileHistory(null)).rejects.toThrow("corrupt_profile_merge_binding");
    await expect(exportProfile()).rejects.toThrow("corrupt_profile_merge_binding");
    await expect(previewProfileMerge(input)).rejects.toThrow("corrupt_profile_merge_binding");
    await expect(applyProfileMerge(input)).rejects.toThrow("corrupt_profile_merge_binding");
  });
}));

test("an empty affected scope prevents push confirmation", () => inProfileInstall(async () => {
  const base = await start();
  const { record } = await reviewed(base, snapshot(ref(2), { ...original, rule: remoteText }));
  expect(record.scopes).toEqual(["machine"]);
  await withDamagedRow("sync:" + record.id, "$.scopes", [""], async () => {
    await expect(confirmProfilePush(record.id, ref(3))).rejects.toThrow("corrupt_profile_sync");
  });
}));

test.each([false, true])("a waiting rule recorded as automatic blocks push confirmation, already pushed %p", confirmed => inProfileInstall(async () => {
  const base = await start();
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, rule: localText }));
  const remote = snapshot(ref(2), { ...original, rule: remoteText });
  const { record } = await reviewed(base, remote);
  expect(record.conflicts).toEqual([original.id]);
  expect(record.automatic).toEqual([]);
  if (confirmed) await confirmProfilePush(record.id, remote.ref);
  await withDamagedRow("sync:" + record.id, "$.automatic", [original.id], async () => {
    await expect(confirmProfilePush(record.id, remote.ref)).rejects.toThrow("corrupt_profile_sync");
  });
}));

test("a malformed sync detail refuses the panel read and the next apply", () => inProfileInstall(async () => {
  const base = await start();
  await reviewed(base, base);
  await withDamagedRow("binding", "$.lastSync.detail", {}, async () => {
    await expect(getBinding()).rejects.toThrow("corrupt_profile_merge_binding");
    await expect(profilePanel()).rejects.toThrow("corrupt_profile_merge_binding");
    await expect(applyProfileMerge({ base, remote: base })).rejects.toThrow("corrupt_profile_merge_binding");
  });
}));

test("each saved S3 record rejects unknown fields and wrong value types", () => inProfileInstall(async () => {
  const base = await start();
  const second = example(2, "machine"), folder = example(3, "project:" + waitingFolder);
  seed([{ ...original, rule: localText }, second]);
  const { record } = await reviewed(base, snapshot(ref(2), { ...original, rule: remoteText },
    { ...second, rule: "Place the square tile on a shelf." }, folder));
  const open = (await profileConflicts()).find(row => row.id === original.id)!;
  const resolution = await resolveProfileConflict(open.id, "local", open.review);
  const store = (await bindings())!;
  const cases = [
    ["binding", "$", "commitCount", "corrupt_profile_merge_binding"],
    ["conflict:" + second.id, "$", "reason", "corrupt_profile_conflict"],
    ["conflict:" + second.id, "$.remote", "why", "corrupt_profile_conflict"],
    ["deferred:" + folder.id, "$", "before", "corrupt_profile_deferred_import"],
    ["sync:" + record.id, "$", "scopes", "corrupt_profile_sync"],
    ["sync:" + resolution.record.id, "$", "at", "corrupt_profile_sync"],
    ["sync:" + resolution.record.id, "$.resolution", "choice", "corrupt_profile_sync"],
  ];
  for (const [key, path, field, error] of cases) {
    expect(store.get(key)).toBeTruthy();
    for (const name of ["extraField", field]) {
      await withDamagedRow(key, path + "." + name, false, async () => {
        expect(() => store.get(key)).toThrow(error);
      });
    }
  }
}));

test.each([
  { automatic: [], valid: true },
  { automatic: [original.id], valid: false },
])("an apply record with empty scopes and automatic $automatic is valid: $valid", ({ automatic, valid }) => inProfileInstall(async () => {
  const base = await start();
  const { record } = await reviewed(base, base);
  const key = "sync:" + record.id;
  const store = (await bindings())!;
  expect(record).toMatchObject({ scopes: [], automatic: [] });
  await withDamagedRow(key, "$.automatic", automatic, async () => {
    if (valid) expect(store.get(key)).toEqual(record);
    else expect(() => store.get(key)).toThrow("corrupt_profile_sync");
  });
}));

test.each([false, true])("confirmation checks the stored sync ID, already pushed %p", confirmed => inProfileInstall(async () => {
  const base = await start();
  const older = await reviewed(base, base);
  const current = await reviewed(base, base);
  const pushed = ref(2);
  if (confirmed) await confirmProfilePush(current.record.id, pushed);
  await withDamagedRow("sync:" + current.record.id, "$.id", older.record.id, async () => {
    await expect(confirmProfilePush(current.record.id, pushed)).rejects.toThrow("corrupt_profile_sync");
  });
}));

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
    const version = sqliteRuntimeVersion();
    const minimum = process.env.LLV_MINIMUM_SQLITE_LIBRARY || version === "3.39.4";
    if (minimum) expect(version).toBe("3.39.4");
    const script = `
      if (${!!minimum}) {
        const { minimumSqliteModule, minimumSqliteLibrary } = await import("@/lib/state/minimumSqlite.fixture");
        const sqlite = minimumSqliteModule(minimumSqliteLibrary());
        const builtin = process.getBuiltinModule.bind(process);
        process.getBuiltinModule = id => id === "bun:sqlite" ? sqlite : builtin(id);
      }
      const { applyProfileMerge } = await import(${JSON.stringify(path.join(import.meta.dir, "sync.ts"))});
      const { roleMemoryCollection } = await import("@/lib/memory/roleStore");
      const { sqliteRuntimeVersion } = await import("@/lib/state/schemaCompatibility");
      const result = await applyProfileMerge({base:{ref:${JSON.stringify(fetched.ref)},rules:new Map(${JSON.stringify([...fetched.rules])})},
        remote:{ref:${JSON.stringify(remote.ref)},rules:new Map(${JSON.stringify([...remote.rules])})}});
      const archived = roleMemoryCollection().get(${JSON.stringify("r:" + added.id)});
      console.log(JSON.stringify({ tree: [...result.tree], state: archived.state, reason: archived.reason, version: sqliteRuntimeVersion() }));`;
    const child = Bun.spawnSync([process.execPath, "-e", script], { timeout: 30_000, stdout: "pipe", stderr: "pipe" });
    expect({ exit: child.exitCode, stderr: child.exitCode ? child.stderr.toString() : "" }).toEqual({ exit: 0, stderr: "" });
    expect(JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!)).toEqual({
      tree: [...tree(local)], state: "archived", reason: "profile", version,
    });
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
  expect(applied.record.scopes).toEqual(["machine"]);
  const checkMissingScope = () => withDamagedRow("sync:" + applied.record.id, "$.scopes", [], async () => {
    await expect(confirmProfilePush(applied.record.id, conflict.ref)).rejects.toThrow("corrupt_profile_sync");
  });
  await checkMissingScope();
  await confirmProfilePush(applied.record.id, conflict.ref);
  await checkMissingScope();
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

test("a curator reason edit preserves agent wording in the conflict queue", () => inProfileInstall(async root => {
  const base = await start();
  const agreed = snapshot(ref(2), original, example(2, "role:*:builder"));
  await reviewed(base, agreed);
  leaveSeatLessons({ lessons: [], source: { origin: "seat", roleId: "orchestrator", project: "tiles",
    fixRound: false, conversationId: "tile-seat" }, rewrite: { id: original.id, rule: localText, why: original.why }, now });
  const author = stored().wordingRevision;
  expect(author?.by).toBe("agent");
  const pass = claimPass({ project: "tiles", repoDir: root, now: Date.parse(now) })!;
  const why = "Each tray has space for a single stripe pattern.";
  applyCuration(pass, { scopes: [{ scope: "machine", revision: scope().revision, order: [original.id] }],
    rewrite: [{ id: original.id, rule: localText, why, note: "Explain the tray capacity." }] }, now);
  expect(stored()).toMatchObject({ why, revisedBy: { by: "curator" }, wordingRevision: author });
  const remote = snapshot(ref(3), { ...original, rule: remoteText }, example(2, "role:*:builder"));
  const { record } = await applyProfileMerge({ base: agreed, remote });
  expect(record.automatic).toEqual([]);
  expect(await profileConflicts()).toMatchObject([{ id: original.id, local: { rule: localText, why } }]);
  expect(stored().rule).toBe(localText);
}));

test.each([false, true])("curator resolution after the first outgoing push, confirmed %p", confirmed => inProfileInstall(async root => {
  const base = await start();
  const pass = claimPass({ project: "tiles", repoDir: root, now: Date.parse(now) })!;
  applyCuration(pass, { scopes: [{ scope: "machine", revision: scope().revision, order: [original.id] }],
    rewrite: [{ id: original.id, rule: localText, note: "Specify the tray arrangement." }] }, now);
  const pending = await applyProfileMerge({ base, remote: base });
  expect((await getBinding()).pendingPush).toBe(true);
  let agreed = base;
  if (confirmed) {
    agreed = { ref: ref(2), rules: pending.tree };
    await confirmProfilePush(pending.record.id, agreed.ref);
    applyCuration(pass, { scopes: [{ scope: "machine", revision: scope().revision, order: [original.id] }],
      rewrite: [{ id: original.id, rule: "Use separate trays for each striped tile.", note: "Clarify tile placement." }] }, now);
  }
  const remote = snapshot(ref(3), { ...original, rule: remoteText });
  const { record } = await reviewed(agreed, remote);
  expect(record.automatic).toEqual(confirmed ? [original.id] : []);
  expect(record.conflicts).toEqual(confirmed ? [] : [original.id]);
  expect(stored().rule).toBe(confirmed ? remoteText : localText);
  if (!confirmed) expect(await profileConflicts()).toMatchObject([{ local: { rule: localText }, remote: { rule: remoteText } }]);
}));

test("queued incoming text enters the existing publication catalog on apply, refresh and rebuild", () => inProfileInstall(async () => {
  let base = await start();
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, rule: localText }));
  const file = refreshLessonKnownValues();
  for (const [index, rule, why] of [
    [2, remoteText, "The circular tiles share a matching pattern."],
    [3, "Sort the amber tiles into pairs.", "The amber pattern identifies the matching tray."],
  ] as const) {
    const remote = snapshot(ref(index), { ...original, rule, why });
    const { record } = await reviewed(base, remote);
    expect(record.scopes).toEqual([]);
    expect(record.conflicts).toEqual([original.id]);
    for (const rebuild of [false, true]) {
      if (rebuild) refreshLessonKnownValues();
      const values = fs.readFileSync(file, "utf8").split("\n");
      expect(values).toContain(rule);
      expect(values).toContain(why);
    }
    base = remote;
  }
}));

test("an excluded fetched rule stays private locally and in the publication catalog after restart", () => inProfileInstall(async () => {
  const base = await start();
  const local = stored();
  await setExclusion(local.id, true);
  const fetched = { ...original, rule: "Keep the blue sample beside the marked tray.", why: "The marked tray records the sample's origin." };
  const remote = snapshot(ref(2), fetched);
  const { tree: applied } = await reviewed(base, remote);
  expect(applied).toEqual(remote.rules);
  expect((await getBinding()).base).toBe(remote.ref);
  expect(stored()).toEqual(local);
  const file = refreshLessonKnownValues();
  expect(fs.readFileSync(file, "utf8").split("\n")).toContain(fetched.rule);
  expect(fs.readFileSync(file, "utf8").split("\n")).toContain(fetched.why);
  const script = `
    const { refreshLessonKnownValues } = await import("@/lib/memory/roleStore");
    const fs = await import("node:fs");
    const values = fs.readFileSync(refreshLessonKnownValues(), "utf8").trim().split("\\n");
    console.log(JSON.stringify(values));`;
  const child = Bun.spawnSync([process.execPath, "-e", script], { timeout: 30_000, stdout: "pipe", stderr: "pipe" });
  expect({ exit: child.exitCode, stderr: child.exitCode ? child.stderr.toString() : "" }).toEqual({ exit: 0, stderr: "" });
  expect(JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!)).toEqual(expect.arrayContaining([fetched.rule, fetched.why]));
}));

test("reason-only profile apply preserves legacy decision wording provenance in current and snapshot", () => inProfileInstall(async () => {
  const base = await start();
  const legacyAuthor = { by: "agent" as const, at: "2025-12-31T23:00:00.000Z" };
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original,
    source: { origin: "decision", author: "typed", project: "tiles", reviewId: "decision-review", roleId: null, fixRound: false },
    revisedBy: legacyAuthor,
  }));
  const remote = snapshot(ref(2), { ...original, why: "The marked tray records the sample's origin." });
  await reviewed(base, remote);
  const current = stored();
  const snapshotId = current.versions?.at(-1);
  expect(current).toMatchObject({ rule: original.rule, why: remote.rules.get(original.id)!.why, wordingRevision: legacyAuthor });
  expect(snapshotId).toBeDefined();
  expect(stored(snapshotId!)).toMatchObject({ rule: original.rule, revisedBy: legacyAuthor });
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
  expect(citedRuleForOperator(original.id)?.text).toBe(edited.rule);
  expect(citedRuleForOperator(original.id, ruleWordingHash(original.rule))?.text).toBe(original.rule);
  const imported = { id: added.id, rule: added.rule, stageId: "profile" };
  expect(projectView("tiles").scopes.find(row => row.scope === "machine")?.active).toContainEqual(expect.objectContaining(imported));
  const panel = JSON.parse(await readRoleMemoryPanel("tiles", { kind: "rule", target: added.id, cursor: "" }));
  expect(panel.items).toEqual([{ scope: "machine", rule: expect.objectContaining(imported) }]);
  const values = fs.readFileSync(lessonKnownValuesFile(), "utf8").split("\n");
  for (const row of [original, edited, added]) for (const value of [row.rule, row.why]) expect(values).toContain(value);
}));

test("duplicate lineage, level conflicts and rejected stale reviews", () => inProfileInstall(async () => {
  const base = await start();
  const duplicate = { ...example(2, "machine"), rule: localText, acceptedDecisionIds: [example(9, "machine").id] };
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
  expect(stored(winner.id).acceptedDecisionIds).toEqual(duplicate.acceptedDecisionIds);
  const [open] = await profileConflicts();
  expect(open).toMatchObject({ reason: "level", localId: level.id, id: other.id });
  await resolveProfileConflict(open.id, "local", open.review);
  const next = await applyProfileMerge({ base: remote, remote });
  expect(next.tree.get(other.id)?.scope).toBe("machine");
  expect(next.tree.has(level.id)).toBe(false);
}));

test.each(["machine", "role:*:builder"])("matches the incoming rewrite against a new local rule at %s", level => inProfileInstall(async () => {
  const base = await start();
  const local = { ...example(2, level), rule: remoteText };
  seed(level === "machine" ? [original, local] : [local]);
  const remote = snapshot(ref(2), { ...original, rule: remoteText });
  const applied = await reviewed(base, remote);
  expect(applied.tree).toEqual(remote.rules);
  if (level === "machine") {
    expect(stored()).toMatchObject({ state: "active", rule: remoteText, mergedFrom: [local.id] });
    expect(stored(local.id)).toMatchObject({ state: "merged", mergedInto: original.id });
    expect(scope().active).toEqual([original.id]);
    expect((await applyProfileMerge({ base: remote, remote })).tree).toEqual(remote.rules);
  } else {
    const [open] = await profileConflicts();
    expect(open).toMatchObject({ id: original.id, localId: local.id, reason: "level", sharedLocal: { rule: original.rule } });
    expect(stored().rule).toBe(original.rule);
    expect(stored(local.id).state).toBe("active");
    const edited = { ...stored(), rule: localText };
    roleMemoryCollection()!.boundedPatch(1, tx => tx.put(edited));
    await expect(resolveProfileConflict(open.id, "remote", open.review)).rejects.toThrow("review_changed");
    expect(stored()).toEqual(edited);
    expect(stored(local.id)).toEqual(local);
    const [refreshed] = await profileConflicts();
    expect(refreshed).toMatchObject({ id: original.id, sharedLocal: { rule: localText }, local: { rule: remoteText } });
    expect(refreshed.review).not.toBe(open.review);
  }
}));

test.each(["map", "move"])("a deferred folder import survives the base move and a later %s", transition => inProfileInstall(async () => {
  const base = await start();
  const folder = "dir-" + "a".repeat(32), target = "repo-" + "b".repeat(32);
  const incoming = example(2, "project:" + folder);
  const waiting = snapshot(ref(2), original, incoming);
  expect((await reviewed(base, waiting)).tree).toEqual(waiting.rules);
  expect((await getBinding()).base).toBe(waiting.ref);
  expect(roleMemoryCollection()!.get("r:" + incoming.id)).toBeNull();
  let ready = waiting;
  if (transition === "map") {
    const binding = await getBinding();
    (await bindings())!.boundedPatch(1, tx => tx.put({ ...binding, folderMap: { [folder]: target } }));
  } else {
    ready = snapshot(ref(3), original, { ...incoming, scope: "machine" });
  }
  expect((await reviewed(waiting, ready)).tree).toEqual(ready.rules);
  expect(stored(incoming.id)).toMatchObject({ scope: transition === "map" ? "project:" + target : "machine", state: "active" });
  const revision = roleMemoryCollection()!.revision();
  expect((await applyProfileMerge({ base: ready, remote: ready })).tree).toEqual(ready.rules);
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  deleteRule(incoming.id, now);
  expect((await applyProfileMerge({ base: ready, remote: ready })).tree.has(incoming.id)).toBe(false);
}));

const waitingFolder = "dir-" + "e".repeat(32);
const mappedProject = "repo-" + "f".repeat(32);
async function mapWaitingFolder() {
  const binding = await getBinding();
  (await bindings())!.boundedPatch(1, tx => tx.put({ ...binding, folderMap: { ...binding.folderMap, [waitingFolder]: mappedProject } }));
}

test.each([false, true])("a deferred move compares with the last imported rule, intervening edit %p", edited => inProfileInstall(async () => {
  const base = await start();
  const moved = { ...original, scope: "project:" + waitingFolder, rule: remoteText };
  const remote = snapshot(ref(2), moved);
  await reviewed(base, remote);
  expect(stored()).toEqual(original);
  if (edited) roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, rule: localText }));
  expect((await applyProfileMerge({ base: remote, remote })).tree).toEqual(remote.rules);
  await mapWaitingFolder();
  const applied = await reviewed(remote, remote);
  expect(applied.tree).toEqual(remote.rules);
  if (edited) {
    const [open] = await profileConflicts();
    expect(open).toMatchObject({ id: original.id, local: { rule: localText }, remote: { rule: remoteText, scope: moved.scope } });
    expect(stored()).toMatchObject({ rule: localText, scope: "machine" });
    await resolveProfileConflict(open.id, "remote", open.review);
  }
  expect(stored()).toMatchObject({ state: "active", rule: remoteText, scope: "project:" + mappedProject });
  const revision = roleMemoryCollection()!.revision();
  const idle = await applyProfileMerge({ base: remote, remote });
  expect(idle.tree).toEqual(remote.rules);
  expect(idle.record.conflicts).toEqual([]);
  expect(await getBinding()).toMatchObject({ pendingPush: false, deferredCount: 0 });
  expect(roleMemoryCollection()!.revision()).toBe(revision);
}));

test.each(["machine", "role:*:builder"])("a remote addition matches a local rewrite at %s", level => inProfileInstall(async () => {
  const base = await start();
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, rule: localText }));
  const added = { ...example(2, level), rule: localText };
  const remote = snapshot(ref(2), original, added);
  const applied = await reviewed(base, remote);
  if (level === "machine") {
    expect(applied.tree).toEqual(tree(added));
    expect(scope().active).toEqual([added.id]);
    expect(stored()).toMatchObject({ state: "merged", mergedInto: added.id });
    expect(stored(added.id)).toMatchObject({ state: "active", mergedFrom: [original.id] });
    expect(applied.record.conflicts).toEqual([]);
    expect((await applyProfileMerge({ base: remote, remote })).tree).toEqual(applied.tree);
  } else {
    expect(applied.tree).toEqual(remote.rules);
    const [open] = await profileConflicts();
    expect(open).toMatchObject({ reason: "level", id: added.id, localId: original.id, local: { scope: "machine" }, remote: { scope: level } });
    expect(stored()).toMatchObject({ rule: localText, state: "active" });
    expect(roleMemoryCollection()!.get("r:" + added.id)).toBeNull();
    await resolveProfileConflict(open.id, "local", open.review);
    expect((await applyProfileMerge({ base: remote, remote })).tree).toEqual(tree({ ...added, scope: "machine", why: original.why }));
  }
}));

test.each(["remote", "both"] as const)("a second fetched ID survives a refreshed %s choice and the next export", choice => inProfileInstall(async () => {
  const base = await start();
  const left = example(2, "machine");
  seed([original, left]);
  const right = { ...example(3, "role:*:builder"), rule: left.rule };
  const remote = snapshot(ref(2), original, right);
  await reviewed(base, remote);
  const [old] = await profileConflicts();
  const independent = { ...left, rule: remoteText };
  const next = snapshot(ref(3), original, right, independent);
  expect((await applyProfileMerge({ base: remote, remote: next })).tree).toEqual(next.rules);
  await expect(resolveProfileConflict(old.id, choice, old.review)).rejects.toThrow("review_changed");
  expect(stored(left.id)).toEqual(left);
  expect(roleMemoryCollection()!.get("r:" + right.id)).toBeNull();
  expect((await applyProfileMerge({ base: next, remote: next })).tree).toEqual(next.rules);
  const [open] = await profileConflicts();
  expect(open).toMatchObject({ localId: left.id, remoteAtLocalId: { rule: remoteText }, remote: { id: right.id } });
  expect(open.review).not.toBe(old.review);
  await resolveProfileConflict(open.id, choice, open.review);
  expect(stored(left.id)).toMatchObject({ rule: remoteText, state: "active" });
  expect(stored(right.id)).toMatchObject({ rule: right.rule, state: "active" });
  expect(await profileConflicts()).toEqual([]);
  const exported = await applyProfileMerge({ base: next, remote: next });
  const expected = new Map(next.rules);
  if (choice === "both") {
    const fresh = [...exported.tree.keys()].filter(id => !next.rules.has(id));
    expect(fresh).toHaveLength(1);
    const copy = { ...tree(left).get(left.id)!, id: fresh[0] };
    expected.set(copy.id, copy);
    expect(stored(copy.id)).toMatchObject({ ...copy, state: "active" });
  }
  expect(exported.tree).toEqual(expected);
  const agreed = { ref: ref(4), rules: exported.tree };
  await confirmProfilePush(exported.record.id, agreed.ref);
  const revision = roleMemoryCollection()!.revision();
  expect((await applyProfileMerge({ base: agreed, remote: agreed })).tree).toEqual(expected);
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  expect(await profileConflicts()).toEqual([]);
}));

test.each([
  ["conflict", "$.remote.why", undefined],
  ["deferred", "$.remote.why", undefined],
  ["conflict", "$.remote.rule", ""],
  ["conflict", "$.local.scope", "personal"],
  ["deferred", "$.remote.why", "Two\nlines"],
] as const)("a corrupt %s side at %s (%p) leaves the reviewed state intact", (kind, field, value) => inProfileInstall(async () => {
  const base = await start();
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, rule: localText }));
  const incoming = example(2, "project:" + waitingFolder);
  const remote = snapshot(ref(2), { ...original, rule: remoteText }, incoming);
  const { record } = await reviewed(base, remote);
  const [open] = await profileConflicts();
  const key = kind === "conflict" ? "conflict:" + open.id : "deferred:" + incoming.id;
  await withDamagedRow(key, field, value, async () => {
    const catalog = fs.readFileSync(lessonKnownValuesFile());
    const error = kind === "conflict" ? "corrupt_profile_conflict" : "corrupt_profile_deferred_import";
    expect(storedProfileReviewTexts).toThrow(error);
    await expect(profileConflicts()).rejects.toThrow(error);
    await expect(resolveProfileConflict(open.id, "remote", open.review)).rejects.toThrow(error);
    await expect(resolveProfileConflict(open.id, "local", open.review)).rejects.toThrow(error);
    await expect(previewProfileMerge({ base: remote, remote })).rejects.toThrow(error);
    await expect(applyProfileMerge({ base: remote, remote })).rejects.toThrow(error);
    await expect(confirmProfilePush(record.id, ref(3))).rejects.toThrow(error);
    expect(fs.readFileSync(lessonKnownValuesFile())).toEqual(catalog);
  });
}));

test("a wording choice waits for folder mapping before it can change the export", () => inProfileInstall(async () => {
  const base = await start();
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...original, rule: localText }));
  const remote = snapshot(ref(2), { ...original, rule: remoteText });
  await reviewed(base, remote);
  const [old] = await profileConflicts();
  const moved = snapshot(ref(3), { ...original, rule: remoteText, scope: "project:" + waitingFolder });
  await applyProfileMerge({ base: remote, remote: moved });
  const [open] = await profileConflicts();
  await expect(resolveProfileConflict(open.id, "local", old.review)).rejects.toThrow("review_changed");
  await expect(resolveProfileConflict(open.id, "local", open.review)).rejects.toThrow("folder_mapping_required");
  expect((await applyProfileMerge({ base: moved, remote: moved })).tree).toEqual(moved.rules);
  expect(await profileConflicts()).toEqual([open]);
  await mapWaitingFolder();
  const [mapped] = await profileConflicts();
  await resolveProfileConflict(mapped.id, "local", mapped.review);
  expect(await profileConflicts()).toEqual([]);
  expect((await applyProfileMerge({ base: moved, remote: moved })).tree).toEqual(tree({ ...original, rule: localText }));
}));

test("a folder-only apply protects fetched text in the existing and rebuilt publication catalog", () => inProfileInstall(async () => {
  const base = await start();
  const file = refreshLessonKnownValues();
  const incoming = { ...example(2, "project:" + waitingFolder), rule: remoteText, why: "A narrow rim fits each round tile." };
  const remote = snapshot(ref(2), original, incoming);
  const { tree: applied, record } = await reviewed(base, remote);
  expect(applied).toEqual(remote.rules);
  expect(record.scopes).toEqual([]);
  expect(record.conflicts).toEqual([]);
  expect(roleMemoryCollection()!.get("r:" + incoming.id)).toBeNull();
  for (const rebuild of [false, true]) {
    if (rebuild) refreshLessonKnownValues();
    const values = fs.readFileSync(file, "utf8").split("\n");
    expect(values).toContain(incoming.rule);
    expect(values).toContain(incoming.why);
  }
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
