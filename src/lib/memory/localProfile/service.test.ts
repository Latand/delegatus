import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { BACKUP_DIRECTORY, backupDatabase, checkDatabaseAtActivation, stateDatabases } from "@/lib/state/durability";
import { recordProjectRemote, recordedProjectRemotes } from "@/lib/projects/aliases";
import { projectIdentityFromDirectory, projectIdentityFromRepositoryRoot } from "@/lib/projects/identity";
import { recordProjectSuccessions } from "@/lib/projects/succession";
import * as scan from "@/lib/scanner/scanCache";
import { createManualProject } from "@/lib/projects/curation";
import { setProjectPresentation } from "@/lib/projects/presentation";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { leaveSeatLessons, roleMemoryCollection } from "../roleStore";
import type { RoleMemoryRule } from "../roleTypes";
import * as source from "../roleViewSource";
import { parseManifest, parseProfileTree, writeRule } from "./format";
import { inProfileInstall } from "./install.fixture";
import { acknowledgeRule, createProfile, exportProfile, listedRules, profileHistory, profilePanel, recordChanges, setExclusion } from "./service";
import { blobId, ProfileRepository } from "./repository";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
const idFor = (i: number) => "r_" + i.toString(16).padStart(16, "0");
const now = "2026-01-01T12:00:00.000Z";
function example(i: number, scope: string): RoleMemoryRule {
  return { kind: "rule", id: idFor(i), scope, rule: `Put the violet sample tile in tray ${i}.`, why: `Tray ${i} has a matching circle.`,
    state: "active", hints: [], source: { project: "tiles", pipelineId: "tile-run", stageId: "arrange", attempt: 1, roleId: "builder", fixRound: false, conversationId: "tile-lesson" },
    createdAt: now, changedAt: now };
}
function seed(rules: RoleMemoryRule[], versions = 0) {
  const store = roleMemoryCollection(true)!;
  const scopes = new Map<string, string[]>();
  store.boundedPatch(rules.length * 2, tx => {
    for (const rule of rules) {
      tx.put(rule);
      const ids = scopes.get(rule.scope) ?? [];
      ids.push(rule.id);
      scopes.set(rule.scope, ids);
    }
    for (const [scope, active] of scopes) tx.put({ kind: "scope", scope, revision: 1, active, history: [] });
  });
  if (versions) store.boundedPatch(versions + 320, tx => {
    // The source retains empty scope rows as well as historical versions.
    for (let i = scopes.size; i < 320; i++) tx.put({
      kind: "scope", scope: "project:repo-" + (1000 + i).toString(16).padStart(32, "0"), revision: 2, active: [], history: [],
    });
    for (let i = 0; i < versions; i++) tx.put({ ...rules[i % rules.length], id: idFor(10_000 + i), state: "archived", versionOf: rules[i % rules.length].id });
  });
}

test("round trips the four active levels through a private bare repo and a file containing history", () => inProfileInstall(async root => {
  const project = (i: number) => (i % 2 ? "repo-" : "dir-") + (i % 22).toString(16).padStart(32, "0");
  const roles = ["builder", "architect", "merger", "deployer"];
  const active = Array.from({ length: 596 }, (_, i) => example(i, i < 53 ? "machine" : i < 188 ? `role:*:${roles[i % 4]}`
    : i < 471 ? `role:${project(i)}:${roles[i % 4]}` : `project:${project(i)}`));
  const withheld = { ...example(601, "machine"), hints: ["email_address" as const] };
  const excluded = example(602, "machine");
  const swarm = example(603, "swarm:builder");
  const personal = example(604, "member:sample");
  seed([...active, withheld, excluded, swarm, personal], 2800);
  fs.writeFileSync(path.join(process.env.HOME!, ".gitconfig"), "[user]\n name = Fixture writer\n[commit]\n gpgsign = true\n[i18n]\n commitEncoding = ISO-8859-1\n");
  expect(git(root, "config", "--global", "user.name")).toBe("Fixture writer");
  expect(git(root, "config", "--get", "commit.gpgsign")).toBe("true");
  expect(git(root, "config", "--get", "i18n.commitEncoding")).toBe("ISO-8859-1");
  const first = (await createProfile("Tile profile", "uk", [excluded.id])).profile!;
  expect(first.ruleCount).toBe(596);
  expect(first.heldBack).toEqual([{ id: withheld.id, reason: "privacy_hint" }]);
  const bare = path.join(process.env.LLV_STATE_DIR!, "profiles", first.profileId + ".git");
  expect(git(bare, "rev-parse", "--is-bare-repository")).toBe("true");
  expect(git(bare, "cat-file", "commit", "HEAD")).not.toMatch(/^encoding /mu);
  const identity = controllerCommitIdentityEnv();
  expect(git(bare, "log", "-1", "--format=%an%n%ae%n%cn%n%ce")).toBe([identity.GIT_AUTHOR_NAME, identity.GIT_AUTHOR_EMAIL, identity.GIT_COMMITTER_NAME, identity.GIT_COMMITTER_EMAIL].join("\n"));

  const memberships = spyOn(source, "scopeMembershipRows");
  try {
    expect((await recordChanges()).profile?.base).toBe(first.base);
    expect(memberships).toHaveBeenCalledTimes(0);
    const updated = { ...active[0], why: "The new circle is amber." };
    roleMemoryCollection()!.boundedPatch(1, tx => tx.put(updated));
    active[0] = updated;
    const second = (await recordChanges()).profile!;
    expect(second.commitCount).toBe(2);
    expect(memberships).toHaveBeenCalledTimes(0);
  } finally { memberships.mockRestore(); }

  expect((await profileHistory(null)).commits.map(commit => [commit.added, commit.changed, commit.removed])).toEqual([[0, 1, 0], [596, 0, 0]]);
  const response = await exportProfile();
  fs.writeFileSync(path.join(root, "saved.bundle"), Buffer.from(await response.arrayBuffer()));
  git(root, "clone", "-q", "-b", "main", "saved.bundle", "copy");
  const copy = path.join(root, "copy");
  const files = git(copy, "ls-files").split("\n");
  const tree = parseProfileTree(files.map(file => [file, fs.readFileSync(path.join(copy, file), "utf8")] as const));
  expect(tree.rules.size).toBe(active.length);
  for (const { id, scope, rule, why } of active) expect(tree.rules.get(id)).toEqual({ id, scope, rule, why });
  for (const commit of git(copy, "rev-list", "HEAD").split("\n")) {
    const paths = git(copy, "ls-tree", "-r", "--name-only", commit);
    for (const row of [withheld, excluded, swarm, personal]) expect(paths).not.toContain(row.id);
  }
}), 60_000);

test("reprojects changed membership and keeps exclusion changes reversible in local history", () => inProfileInstall(async () => {
  const a = example(1, "machine"), b = example(2, "role:*:builder");
  seed([a, b]);
  await createProfile("Tiles", "en", []);
  await setExclusion(b.id, true);
  expect((await recordChanges()).profile).toMatchObject({ excluded: [b.id], ruleCount: 1 });
  await setExclusion(b.id, false);
  expect((await recordChanges()).profile).toMatchObject({ excluded: [], ruleCount: 2 });
  roleMemoryCollection()!.boundedPatch(2, tx => {
    tx.put({ ...a, state: "archived" });
    tx.put({ kind: "scope", scope: a.scope, revision: 2, active: [], history: [] });
  });
  const reads = spyOn(source, "scopeMembershipRows");
  try {
    expect((await recordChanges()).profile?.ruleCount).toBe(1);
    expect(reads.mock.calls.flatMap(([scopes]) => scopes)).toEqual(["machine"]);
  } finally { reads.mockRestore(); }
  expect((await profileHistory(null)).commits[0].removed).toBe(1);
  await expect(profileHistory("unknown")).rejects.toThrow("invalid_cursor");
}));

test("replays a stored commit whose ref move was interrupted and refuses a second binding", () => inProfileInstall(async () => {
  const fail = spyOn(ProfileRepository.prototype, "settle").mockRejectedValueOnce(new Error("interrupted"));
  try { await expect(createProfile("Tiles", "en", [])).rejects.toThrow("interrupted"); }
  finally { fail.mockRestore(); }
  const stored = (await profilePanel()).profile!;
  expect(stored.commitCount).toBe(1);
  const bare = new ProfileRepository(stored.profileId).directory;
  expect(git(bare, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).toBe("");
  expect((await profileHistory(null)).commits[0].commit).toBe(stored.base!);
  expect(git(bare, "rev-parse", "HEAD")).toBe(stored.base!);
  expect((await recordChanges()).profile?.commitCount).toBe(1);
  await expect(createProfile("Another", "en", [])).rejects.toThrow("profile_changed");
}));

test("a privacy race leaves neither the rejected tree nor its unique blob in the profile object database", () => inProfileInstall(async root => {
  const row = example(2, "machine");
  seed([row]);
  const first = (await createProfile("Tiles", "en", [row.id])).profile!;
  await setExclusion(row.id, false);
  const bare = path.join(process.env.LLV_STATE_DIR!, "profiles", first.profileId + ".git");
  git(root, "clone", "--bare", bare, "candidate.git");
  const candidateRepo = path.join(root, "candidate.git");
  let rejectedTree = "", rejectedCommit = "";
  const implementation = ProfileRepository.prototype.commit;
  const race = spyOn(ProfileRepository.prototype, "commit").mockImplementationOnce(async function (this: ProfileRepository, ...args) {
    const candidate = await implementation.apply(this, args);
    execFileSync("git", ["unpack-objects"], { cwd: candidateRepo, input: Buffer.from(candidate.pack!, "base64") });
    rejectedTree = git(candidateRepo, "rev-parse", candidate.base + "^{tree}");
    rejectedCommit = candidate.base;
    roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...row, hints: ["email_address"] }));
    return candidate;
  });
  try { await expect(recordChanges()).rejects.toThrow("memory_changed"); }
  finally { race.mockRestore(); }
  expect((await profileHistory(null)).commits.map(commit => commit.commit)).toEqual([first.base!]);
  const rejectedBlob = blobId(writeRule(row.scope, row).text);
  expect(git(candidateRepo, "rev-parse", rejectedTree + ":machine/" + row.id + ".md")).toBe(rejectedBlob);
  const objects = git(bare, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n");
  for (const object of [rejectedTree, rejectedCommit, rejectedBlob]) expect(objects).not.toContain(object);
  const retried = (await recordChanges()).profile!;
  expect(retried).toMatchObject({ commitCount: 1, ruleCount: 0, excluded: [], heldBack: [{ id: row.id, reason: "privacy_hint" }] });
  expect(git(bare, "ls-tree", "--name-only", "-r", "HEAD")).toBe("profile.json");
}));

test("a seat lesson and its rewrite keep one id across commits, with the current reason available in the owner's list", () => inProfileInstall(async () => {
  const source = { origin: "seat" as const, project: "repo-" + "a".repeat(32), roleId: "orchestrator" as const, fixRound: false as const, conversationId: "tile-arranger" };
  const original = { scope: "project" as const, rule: "Place the blue triangle in the round tray.", why: "The example tray is marked in blue." };
  const id = leaveSeatLessons({ source, now, lessons: [original] }).left[0].id;
  const first = (await createProfile("Tiles", "en", [])).profile!;
  const revised = { id, rule: "Place the blue triangle between the two sample tiles.", why: "There is a triangle-shaped gap." };
  leaveSeatLessons({ source, now: "2026-01-01T12:01:00.000Z", lessons: [], rewrite: revised });
  const second = (await recordChanges()).profile!;
  const bare = path.join(process.env.LLV_STATE_DIR!, "profiles", first.profileId + ".git");
  const rulePath = "projects/" + source.project + "/" + id + ".md";
  for (const [head, expected] of [[first.base!, original], [second.base!, revised]] as const) {
    const parsed = parseProfileTree([["profile.json", git(bare, "show", head + ":profile.json")], [rulePath, git(bare, "show", head + ":" + rulePath)]]);
    expect(parsed.rules.get(id)).toEqual({ id, scope: "project:" + source.project, rule: expected.rule, why: expected.why });
  }
  await setExclusion(id, true);
  expect((await listedRules("excluded", null)).items).toEqual([{ ...revised, scope: "project:" + source.project, reason: "excluded" }]);
}));

test("selecting multiple exclusions leaves every unrelated edit pending until Record", () => inProfileInstall(async root => {
  const original = example(1, "machine"), a = example(2, "machine"), b = example(3, "machine");
  seed([original]);
  const first = (await createProfile("Tiles", "en", [])).profile!;
  const edit = { ...original, why: "The example now uses a square tray." };
  seed([edit, a, b]);
  for (const id of [a.id, b.id]) {
    expect((await setExclusion(id, true)).profile).toMatchObject({ base: first.base, dirty: true, commitCount: 1 });
  }
  expect((await recordChanges()).profile).toMatchObject({ dirty: false, commitCount: 2, ruleCount: 1 });
  fs.writeFileSync(path.join(root, "saved.bundle"), Buffer.from(await (await exportProfile()).arrayBuffer()));
  git(root, "clone", "--bare", "saved.bundle", "history.git");
  const copy = path.join(root, "history.git");
  const commits = git(copy, "rev-list", "--reverse", "main").split("\n");
  expect(commits).toHaveLength(2);
  for (const [index, commit] of commits.entries()) {
    const files = git(copy, "ls-tree", "-r", "--name-only", commit).split("\n");
    expect(files).toEqual(["machine/" + original.id + ".md", "profile.json"]);
    const contents = files.map(file => git(copy, "show", commit + ":" + file));
    for (const excluded of [a, b]) {
      expect(contents.join("\n")).not.toContain(excluded.rule);
      expect(contents.join("\n")).not.toContain(excluded.why);
    }
    expect(contents[0]).toContain(index === 0 ? original.why : edit.why);
  }
}));

test("owner review follows the exact hinted rule and reason across refresh and record", () => inProfileInstall(async () => {
  const a = { ...example(1, "machine"), hints: ["email_address" as const] };
  const b = { ...example(2, "machine"), hints: ["email_address" as const] };
  seed([a, b]);
  const first = (await createProfile("Tiles", "en", [])).profile!;
  const review = (await listedRules("heldBack", null)).items[0].review!;
  await expect(acknowledgeRule(b.id, review)).rejects.toThrow("review_changed");
  await acknowledgeRule(a.id, review);
  expect((await listedRules("heldBack", null)).items[0]).toMatchObject({ id: a.id, review, acknowledged: true });
  const accepted = (await recordChanges()).profile!;
  expect(accepted).toMatchObject({ ruleCount: 1, heldBack: [{ id: b.id, reason: "privacy_hint" }] });
  const edited = { ...a, why: "The example markings are green." };
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put(edited));
  const after = (await recordChanges()).profile!;
  expect(after.ruleCount).toBe(0);
  await expect(acknowledgeRule(a.id, review)).rejects.toThrow("review_changed");
  const fresh = (await listedRules("heldBack", null)).items[0];
  expect(fresh).toMatchObject({ id: a.id, why: edited.why, acknowledged: false });
  expect(fresh.review).not.toBe(review);
  const bare = path.join(process.env.LLV_STATE_DIR!, "profiles", first.profileId + ".git");
  for (const commit of git(bare, "rev-list", "HEAD").split("\n")) {
    const files = git(bare, "ls-tree", "-r", "--name-only", commit);
    expect(files).not.toContain(b.id);
    expect(files.includes(a.id)).toBe(commit === accepted.base);
  }
}));

test("records the registered folder name and presentation-only renames without reading a scope", () => inProfileInstall(async root => {
  const folder = createManualProject("Tile workshop", root);
  if (!folder.ok) throw new Error(folder.code);
  const key = folder.entry.project;
  seed([example(1, "project:" + key)]);
  const first = (await createProfile("Tiles", "en", [])).profile!;
  const reads = spyOn(source, "scopeMembershipRows");
  try {
    await setProjectPresentation("dir-" + "a".repeat(32), { name: "Another workshop" }, "operator", undefined, now);
    expect((await profilePanel()).profile?.dirty).toBe(false);
    await setProjectPresentation(key, { name: "Mosaic workshop" }, "operator", undefined, now);
    expect((await profilePanel()).profile?.dirty).toBe(true);
    const next = (await recordChanges()).profile!;
    expect(next).toMatchObject({ dirty: false, commitCount: 2, ruleCount: 1 });
    const bare = path.join(process.env.LLV_STATE_DIR!, "profiles", first.profileId + ".git");
    if (!first.base || !next.base) throw new Error("Expected two recorded commits");
    for (const [head, name] of [[first.base, "Tile workshop"], [next.base, "Mosaic workshop"]] as const) {
      expect(parseManifest(git(bare, "show", head + ":profile.json")).projects[key]).toEqual({ kind: "dir", name });
    }
    expect((await recordChanges()).profile?.base).toBe(next.base);
    expect(reads).toHaveBeenCalledTimes(0);
  } finally { reads.mockRestore(); }
}));

test("a revision change during Create exposes the failed first recording for retry", () => inProfileInstall(async () => {
  const rule = example(1, "machine");
  seed([rule]);
  const commit = ProfileRepository.prototype.commit;
  const race = spyOn(ProfileRepository.prototype, "commit").mockImplementationOnce(async function (this: ProfileRepository, ...args) {
    const candidate = await commit.apply(this, args);
    expect(await profilePanel()).toMatchObject({ state: "creating", profile: { ruleCount: 1 } });
    await expect(recordChanges()).rejects.toThrow("profile_changed");
    roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...rule, hints: ["email_address"] }));
    return candidate;
  });
  try { await expect(createProfile("Tiles", "en", [])).rejects.toThrow("memory_changed"); }
  finally { race.mockRestore(); }
  const panel = await profilePanel();
  expect(panel).toMatchObject({ state: "retryable", profile: { base: null, lastSync: { outcome: "failed", detail: "memory_changed" } } });
  const bare = new ProfileRepository(panel.profile!.profileId).directory;
  expect(git(bare, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).toBe("");
  expect(await recordChanges()).toMatchObject({ state: "local", profile: { ruleCount: 0, commitCount: 1 } });
  expect(git(bare, "ls-tree", "--name-only", "-r", "HEAD")).toBe("profile.json");
}));

test("reopening the profile after the creator exits can finish the first commit", () => inProfileInstall(async () => {
  const code = `
    import { ProfileRepository } from "./src/lib/memory/localProfile/repository";
    import { createProfile } from "./src/lib/memory/localProfile/service";
    ProfileRepository.prototype.commit = async () => process.exit(0);
    await createProfile("Tiles", "en", []);
    throw new Error("First recording passed interruption point");
  `;
  await promisify(execFile)(process.execPath, ["--no-env-file", "-e", code], { timeout: 20_000 });
  const panel = await profilePanel();
  expect(panel).toMatchObject({ state: "retryable", profile: { base: null, ruleCount: 0 } });
  expect(await recordChanges()).toMatchObject({ state: "local", profile: { profileId: panel.profile!.profileId, commitCount: 1 } });
}), 30_000);

test.each(["history", "export", "record"])("%s reconciles a restored state database and preserves the later Git history", action => inProfileInstall(async root => {
  const rule = example(1, "machine");
  seed([rule]);
  const first = (await createProfile("Tiles", "en", [])).profile!;
  const stateDirectory = process.env.LLV_STATE_DIR!;
  const database = stateDatabases(stateDirectory).find(db => db.name === "state.sqlite")!;
  const backupDirectory = path.join(stateDirectory, BACKUP_DIRECTORY);
  if (action === "history") {
    // Backups written before the profile recorded its database identity.
    const db = new Database(database.filename);
    try {
      db.query("UPDATE state_rows SET value_json = json_remove(value_json, '$.baseDatabase') WHERE collection = ? AND row_key = ?")
        .run("memory_profile_sync", "binding");
    } finally { db.close(); }
  }
  expect(backupDatabase(database, { backupDirectory, now: new Date(now), freeBytes: () => Number.MAX_SAFE_INTEGER }).state).toBe("taken");
  const edit = { ...rule, why: "The second tray has a square mark." };
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put(edit));
  const second = (await recordChanges()).profile!;
  expect(second.commitCount).toBe(2);
  // Drive the real backup selection and file swap after an activation check reports damage.
  expect(checkDatabaseAtActivation(database, { stateDirectory, now: new Date("2026-01-01T13:00:00Z"), testHooks: {
    inspect: () => ({ verdict: "corrupt", detail: "fixture damage" }),
  } }).state).toBe("restored");
  expect((await profilePanel()).profile?.base).toBe(first.base);
  const bare = new ProfileRepository(first.profileId).directory;
  expect(git(bare, "rev-parse", "main")).toBe(second.base!);
  if (action === "record") expect((await recordChanges()).profile?.commitCount).toBe(3);
  const download = action === "export" ? await (await exportProfile()).arrayBuffer() : null;
  const history = await profileHistory(null);
  const restored = history.commits[0].commit;
  expect(history.commits.map(entry => entry.commit)).toEqual([restored, second.base!, first.base!]);
  expect(history.commits[0]).toMatchObject({ added: 0, changed: 1, removed: 0 });
  expect((await recordChanges()).profile).toMatchObject({ base: restored, commitCount: 3, dirty: false });
  fs.writeFileSync(path.join(root, "saved.bundle"), Buffer.from(download ?? await (await exportProfile()).arrayBuffer()));
  git(root, "clone", "--bare", "saved.bundle", "saved.git");
  const copy = path.join(root, "saved.git");
  expect(git(copy, "rev-list", "main").split("\n")).toEqual([restored, second.base!, first.base!]);
  expect(git(copy, "rev-parse", "main^{tree}")).toBe(git(copy, "rev-parse", first.base + "^{tree}"));
  expect(git(copy, "show", second.base + ":machine/" + rule.id + ".md")).toContain(edit.why);
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...rule, why: "The third tray is violet." }));
  expect((await recordChanges()).profile?.commitCount).toBe(4);
  expect(git(bare, "rev-parse", "main^")).toBe(restored);
}), 30_000);

test("a history reader delayed across a new commit cannot reconcile its stale binding", () => inProfileInstall(async () => {
  const rule = example(1, "machine");
  seed([rule]);
  await createProfile("Tiles", "en", []);
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...rule, why: "The tray changed." }));
  const settle = ProfileRepository.prototype.settle;
  const delayed = spyOn(ProfileRepository.prototype, "settle").mockImplementationOnce(async function (this: ProfileRepository, ...args) {
    expect((await recordChanges()).profile?.commitCount).toBe(2);
    return settle.apply(this, args);
  });
  try { await expect(profileHistory(null)).rejects.toThrow("profile_changed"); }
  finally { delayed.mockRestore(); }
  expect((await profileHistory(null)).commits).toHaveLength(2);
}));

test("an advanced ref without a database restore stays untouched", () => inProfileInstall(async () => {
  const first = (await createProfile("Tiles", "en", [])).profile!;
  const repo = new ProfileRepository(first.profileId);
  const rule = example(1, "machine");
  const file = writeRule(rule.scope, rule);
  const later = await repo.commit(first.base, new Map([[file.path, file.text]]), new Set(), {
    machine: "Tile shelf", added: 1, changed: 0, removed: 0,
  });
  await repo.settle(later.base, first.base, () => Buffer.from(later.pack!, "base64"));
  await expect(profileHistory(null)).rejects.toThrow("profile_changed");
  await expect(exportProfile()).rejects.toThrow("profile_changed");
  await expect(recordChanges()).rejects.toThrow("profile_changed");
  expect((await profilePanel()).profile?.base).toBe(first.base);
  expect(git(repo.directory, "rev-parse", "main")).toBe(later.base);
}));

test("manifest uses the registered repository name and the scanner's ordinary folder label", () => inProfileInstall(async root => {
  const repo = path.join(root, "tile-repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "remote", "add", "origin", "../tile-origin.git");
  const manual = createManualProject("Registered tiles", repo);
  if (!manual.ok) throw new Error(manual.code);
  const key = manual.entry.project;
  const { canonicalRemote } = projectIdentityFromRepositoryRoot(repo)!;
  recordProjectRemote({ project: key, canonicalRemote });
  expect(recordedProjectRemotes()[key]).toBe(canonicalRemote);
  const folder = projectIdentityFromDirectory(path.join(root, "tile-shelf"))!;
  const catalog = [{ project: folder.project, displayName: folder.displayName, smt: 1, conversations: 1 }];
  const scanned = spyOn(scan, "lastScannedProjectCatalog").mockReturnValue(catalog);
  try {
    seed([example(1, "project:" + key), example(2, "project:" + folder.project)]);
    const first = (await createProfile("Tiles", "en", [])).profile!;
    const bare = new ProfileRepository(first.profileId).directory;
    expect(parseManifest(git(bare, "show", "HEAD:profile.json")).projects).toEqual({
      [key]: { kind: "repo", name: "Registered tiles" }, [folder.project]: { kind: "dir", name: folder.displayName },
    });
    const reads = spyOn(source, "scopeMembershipRows");
    try {
      expect((await recordChanges()).profile?.base).toBe(first.base);
      scanned.mockReturnValue([{ ...catalog[0], displayName: "Renamed shelf" }]);
      expect((await profilePanel()).profile?.dirty).toBe(true);
      expect((await recordChanges()).profile?.commitCount).toBe(2);
      expect(parseManifest(git(bare, "show", "HEAD:profile.json")).projects[folder.project].name).toBe("Renamed shelf");
      expect(reads).toHaveBeenCalledTimes(0);
    } finally { reads.mockRestore(); }
  } finally { scanned.mockRestore(); }
}));

test.each(["Create", "Record"])("%s exports the repository name under the original rule key before the next scan", action => inProfileInstall(async root => {
  const directory = path.join(root, "Tile shelf");
  fs.mkdirSync(directory);
  const folder = projectIdentityFromDirectory(directory)!;
  const rule = example(1, "project:" + folder.project);
  seed([rule]);
  const scanned = spyOn(scan, "lastScannedProjectCatalog").mockReturnValue([
    { ...folder, projectRoot: directory, smt: 1, conversations: 1 },
  ]);
  const reads = spyOn(source, "scopeMembershipRows");
  try {
    if (action === "Record") {
      const first = (await createProfile("Tiles", "en", [])).profile!;
      const bare = new ProfileRepository(first.profileId).directory;
      expect(parseManifest(git(bare, "show", "HEAD:profile.json")).projects[folder.project].name).toBe("Tile shelf");
    }
    git(directory, "init", "-q");
    git(directory, "remote", "add", "origin", "../mosaics.git");
    const repository = projectIdentityFromRepositoryRoot(directory)!;
    // Create also covers a saved succession without a recorded remote.
    if (action === "Record") recordProjectRemote(repository);
    const moved = recordProjectSuccessions([{ source: folder.project, target: repository.project, displayName: repository.displayName }]);
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({ source: folder.project, displayName: "mosaics" });

    reads.mockClear();
    if (action === "Record") {
      expect((await profilePanel()).profile?.dirty).toBe(true);
      expect((await recordChanges()).profile?.commitCount).toBe(2);
      expect(reads).toHaveBeenCalledTimes(0);
    } else {
      expect((await createProfile("Tiles", "en", [])).profile?.commitCount).toBe(1);
      reads.mockClear();
    }
    const base = (await profilePanel()).profile!.base;
    expect((await recordChanges()).profile?.base).toBe(base);
    expect(reads).toHaveBeenCalledTimes(0);
    fs.writeFileSync(path.join(root, "tiles.bundle"), Buffer.from(await (await exportProfile()).arrayBuffer()));
    git(root, "clone", "--bare", "tiles.bundle", "tiles.git");
    const copy = path.join(root, "tiles.git");
    expect(parseManifest(git(copy, "show", "main:profile.json")).projects).toEqual({
      [folder.project]: { kind: "dir", name: "mosaics" },
    });
    expect(git(copy, "show", `main:projects/${folder.project}/${rule.id}.md`)).toContain(rule.rule);
  } finally {
    reads.mockRestore();
    scanned.mockRestore();
  }
}));

test("a multiline project rename round trips through Create, Record and bundle download", () => inProfileInstall(async root => {
  const key = "dir-" + "c".repeat(32);
  seed([example(1, "project:" + key)]);
  const initial = "Tile\nworkshop";
  const renamed = "Amber\r\ntiles";
  await setProjectPresentation(key, { name: initial }, "operator", undefined, now);
  const first = (await createProfile("Tiles", "en", [])).profile!;
  await setProjectPresentation(key, { name: renamed }, "operator", undefined, now);
  const next = (await recordChanges()).profile!;
  expect(next.commitCount).toBe(2);
  fs.writeFileSync(path.join(root, "tiles.bundle"), Buffer.from(await (await exportProfile()).arrayBuffer()));
  git(root, "clone", "--bare", "tiles.bundle", "tiles.git");
  for (const [head, name] of [[first.base!, initial], [next.base!, renamed]] as const) {
    expect(parseManifest(git(path.join(root, "tiles.git"), "show", head + ":profile.json")).projects[key].name).toBe(name);
  }
}));
