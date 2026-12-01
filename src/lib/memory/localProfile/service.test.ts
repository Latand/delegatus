import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, spyOn, test } from "bun:test";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { leaveSeatLessons, roleMemoryCollection } from "../roleStore";
import type { RoleMemoryRule } from "../roleTypes";
import * as source from "../roleViewSource";
import { parseProfileTree } from "./format";
import { inProfileInstall } from "./install.fixture";
import { createProfile, exportProfile, listedRules, profileHistory, profilePanel, recordChanges, setExclusion } from "./service";
import { ProfileRepository } from "./repository";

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
  fs.writeFileSync(path.join(process.env.HOME!, ".gitconfig"), "[user]\n name = Fixture writer\n[commit]\n gpgsign = true\n");
  const first = (await createProfile("Tile profile", "uk", [excluded.id])).profile!;
  expect(first.ruleCount).toBe(596);
  expect(first.heldBack).toEqual([{ id: withheld.id, reason: "privacy_hint" }]);
  const bare = path.join(process.env.LLV_STATE_DIR!, "profiles", first.profileId + ".git");
  expect(git(bare, "rev-parse", "--is-bare-repository")).toBe("true");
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
  expect((await setExclusion(b.id, true)).profile).toMatchObject({ excluded: [b.id], ruleCount: 1 });
  expect((await setExclusion(b.id, false)).profile).toMatchObject({ excluded: [], ruleCount: 2 });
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
  expect((await profileHistory(null)).commits[0].commit).toBe(stored.base!);
  expect((await recordChanges()).profile?.commitCount).toBe(1);
  await expect(createProfile("Another", "en", [])).rejects.toThrow("profile_changed");
}));

test("a new privacy hint arriving during Git work refuses the stale tree before its ref moves", () => inProfileInstall(async () => {
  const row = example(2, "machine");
  seed([row]);
  const first = (await createProfile("Tiles", "en", [row.id])).profile!;
  const implementation = ProfileRepository.prototype.commit;
  const race = spyOn(ProfileRepository.prototype, "commit").mockImplementationOnce(async function (this: ProfileRepository, ...args) {
    const candidate = await implementation.apply(this, args);
    roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...row, hints: ["email_address"] }));
    return candidate;
  });
  try { await expect(setExclusion(row.id, false)).rejects.toThrow("memory_changed"); }
  finally { race.mockRestore(); }
  expect((await profileHistory(null)).commits.map(commit => commit.commit)).toEqual([first.base!]);
  const retried = (await setExclusion(row.id, false)).profile!;
  expect(retried).toMatchObject({ commitCount: 1, ruleCount: 0, excluded: [], heldBack: [{ id: row.id, reason: "privacy_hint" }] });
  const bare = path.join(process.env.LLV_STATE_DIR!, "profiles", first.profileId + ".git");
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
