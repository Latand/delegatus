import { execFileSync } from "node:child_process";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "bun:test";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { recordProjectRemote } from "@/lib/projects/aliases";
import { readProjectCatalog, seedProjectCatalogForTests } from "@/lib/scanner/projectCatalogStore";
import { inProfileInstall } from "../localProfile/install.fixture";
import { createProfile, publicationSource, setExclusion } from "../localProfile/service";
import type { JsonCaller } from "../profileModel";
import { roleMemoryCollection } from "../roleStore";
import type { RoleMemoryRule } from "../roleTypes";
import { swarmRuleId } from "../swarmPack";
import { defaultLevels, publicFiles, publicRule, reviewOriginals, type ReviewRow } from "./cleaner";
import { checkTarget } from "./output";
import { publicationPrivacy, writtenGate } from "./privacy";
import { publicationAction } from "./service";

const project = "repo-" + "2".repeat(32);
const at = "2026-05-06T07:08:09.000Z";
const id = (index: number) => "r_" + index.toString(16).padStart(16, "0");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
const fileTarget = { kind: "file" as const };
const clean = { action: "clean" as const, levels: defaultLevels, license: "CC0-1.0" as const, target: fileTarget };

function sample(index: number, scope = "role:*:builder"): RoleMemoryRule {
  return { kind: "rule", id: id(index), scope, rule: `Sort the sample in marked tray ${index}.`,
    why: `The printed circle carries mark ${index}.`, state: "active", hints: [], createdAt: at, changedAt: at,
    source: { project, pipelineId: "tile-run", stageId: "arrange", attempt: 1, roleId: "builder", fixRound: false, conversationId: "tile-session" } };
}
async function install(rules: RoleMemoryRule[], language: "en" | "uk" = "en") {
  const byScope = new Map<string, string[]>();
  roleMemoryCollection(true)!.boundedPatch(rules.length * 2, tx => {
    for (const row of rules) {
      tx.put(row);
      byScope.set(row.scope, [...byScope.get(row.scope) ?? [], row.id]);
    }
    for (const [scope, active] of byScope) tx.put({ kind: "scope", scope, revision: 1, active, history: [] });
  });
  recordProjectRemote({ project, canonicalRemote: "forge.invalid/fixtures/violet-loom" });
  return createProfile("Private tile shelf", language, []);
}

type Numbered = { number: number; text: string; role: string | null; level: string };
function answer(decide: (row: Numbered) => { text: string; disposition: string; target: string }) {
  const observed: Numbered[] = [];
  const model: JsonCaller = async input => {
    const rows: Numbered[] = JSON.parse(input.prompt.slice(input.prompt.lastIndexOf("\n") + 1));
    observed.push(...rows);
    return { answer: { rows: rows.map(row => ({ number: row.number, reason: "Practice reviewed.", ...decide(row) })).reverse() },
      model: "fixture", inputTokens: 0, outputTokens: 0, durationMs: 0 };
  };
  return { observed, model, now: () => new Date(at) };
}
const keep = (row: Numbered) => ({ text: row.text, disposition: "keep", target: row.role ?? "machine" });

test("numbered model output loses each private row and the written gate refuses independent control copies", () => inProfileInstall(async () => {
  const rows = Array.from({ length: 8 }, (_, i) => sample(i + 1));
  const hidden = sample(99, "project:" + project);
  const held = { ...sample(88), rule: "Inspect the violet-loom trays." };
  await install([...rows, held, hidden]);
  recordProjectRemote({ project: "repo-" + "3".repeat(32), canonicalRemote: "forge.invalid/fixtures/zqx" });
  const unknownKey = "dir-" + "4".repeat(32);
  const planted = ["/" + ["home", "tile-fixture", "notes"].join("/"), ["tiles", "fixture-mail.org"].join("@"),
    unknownKey, "zqx", hidden.rule, hidden.why];
  const ports = answer(row => {
    const index = rows.findIndex(rule => rule.rule === row.text);
    return index < 6 ? { text: "Check " + planted[index], disposition: "rewrite", target: "builder" }
      : index === 6 ? { text: "Check the trays in this project before sorting.", disposition: "move", target: "machine" }
      : keep(row);
  });
  const preview = await (await publicationAction(clean, ports)).json();
  expect(ports.observed.map(row => row.text).sort()).toEqual(rows.map(row => row.rule).sort());
  expect(preview.rows.find((row: ReviewRow) => row.id === held.id)).toMatchObject({ disposition: "drop", reason: "project_identity" });
  const reasons = ["home_path", "email_address", "project_key", "project_identity", "stored_rule", "private_reason", "LESSON_WRONG_LEVEL"];
  for (const [i, reason] of reasons.entries())
    expect(preview.rows.find((row: ReviewRow) => row.id === rows[i].id)).toMatchObject({ disposition: "drop", publicText: null, reason });
  expect(preview.changes).toHaveLength(1);
  const { repo, head } = await publicationSource();
  const privacy = publicationPrivacy(await repo.profileTree(head));
  const controls = new Map(planted.map((value, i) => [`control-${i}.md`, "Check " + value + "\n"]));
  expect(privacy.labels.has(unknownKey)).toBe(false);
  expect(privacy.labels.has("zqx")).toBe(true);
  const originals = reviewOriginals(preview.rows);
  const original = publicRule(preview.rows.find((row: ReviewRow) => row.id === rows[7].id))!;
  controls.set("second-copy.md", original.bytes);
  const failures = await writtenGate(new Map([...controls, [original.file, original.bytes]]), privacy, originals);
  expect(failures.has(original.file)).toBe(false);
  expect(failures.get("second-copy.md")).toBe("stored_rule");
  expect(failures.get("control-2.md")).toBe("project_key");
  expect(failures.get("control-3.md")).toBe("project_identity");
  const modified = await writtenGate(new Map([[original.file, original.bytes + rows[7].rule]]), privacy, originals);
  expect(modified.get(original.file)).toBe("stored_rule");
  expect([...failures.keys()].sort()).toEqual([...controls.keys()].sort());
}), 60_000);

test("review and independent rule files reject encoded reasons, emphasized keys, retained names and project-specific moves", () => inProfileInstall(async () => {
  const hidden = { ...sample(99, "project:" + project), why: "Measure the ochre%20sample first." };
  const kept = { ...sample(20), rule: "Place the teal%20sample last." };
  const unknownKey = "dir-" + "4".repeat(32);
  const rootName = "speckled-spindle";
  const projectName = "Amber bobbin";
  const cases = [
    { text: "Check again. " + hidden.why, reason: "private_reason" },
    { text: "Check again. " + decodeURIComponent(hidden.why), reason: "private_reason" },
    { text: `Check _${unknownKey}_ again.`, reason: "project_key" },
    { text: `Check the ${rootName} trays.`, reason: "project_identity" },
    { text: `Check the ${projectName} trays.`, reason: "project_identity" },
    { text: "Follow the conventions in **this** project.", reason: "LESSON_WRONG_LEVEL" },
  ].map((item, i) => ({ ...item, source: sample(i + 1) }));
  await install([...cases.map(item => item.source), kept, hidden]);
  seedProjectCatalogForTests({ files: { fixture: {
    cwd: "/srv/fixtures/checkout", projectRoot: "/srv/fixtures/" + rootName, projectName,
  } } });
  expect(readProjectCatalog().files.size).toBe(0);
  const ports = answer(row => {
    const item = cases.find(item => item.source.rule === row.text);
    if (!item) return keep(row);
    return item.reason === "LESSON_WRONG_LEVEL" ? { text: item.text, target: "machine", disposition: "move" }
      : { text: item.text, target: "builder", disposition: "rewrite" };
  });
  const preview = await (await publicationAction(clean, ports)).json();
  expect(ports.observed.map(row => row.text).sort()).toEqual([kept.rule, ...cases.map(item => item.source.rule)].sort());
  for (const { source, reason } of cases) {
    expect(preview.rows.find((row: ReviewRow) => row.id === source.id)).toMatchObject({ disposition: "drop", after: null, publicText: null, reason });
  }
  const files = publicFiles(preview.rows, JSON.stringify(preview.manifest));
  const keptRule = publicRule(preview.rows.find((row: ReviewRow) => row.id === kept.id))!;
  expect([...files.keys()].sort()).toEqual(["profile.json", keptRule.file].sort());
  expect(files.get(keptRule.file)).toBe(keptRule.prefix + kept.rule + "\n");

  const { repo, head } = await publicationSource();
  const privacy = publicationPrivacy(await repo.profileTree(head));
  expect(privacy.labels.has(unknownKey)).toBe(false);
  const controls = cases.map(({ text, reason }) => {
    const machine = reason === "LESSON_WRONG_LEVEL";
    const ruleId = swarmRuleId(machine ? "machine" : "builder", text);
    const file = (machine ? "machine/" : "roles/builder/all-projects/") + ruleId + ".md";
    return { file, bytes: `---\nid: ${ruleId}\n---\n${text}\n`, reason };
  });
  const controlFiles = new Map(controls.map(({ file, bytes }) => [file, bytes] as const));
  controlFiles.set(keptRule.file, keptRule.bytes);
  controlFiles.set("duplicate.md", keptRule.bytes);
  const failures = await writtenGate(controlFiles, privacy, reviewOriginals(preview.rows));
  expect(failures.has(keptRule.file)).toBe(false);
  expect(failures.get("duplicate.md")).toBe("stored_rule");
  for (const { file, reason } of controls) expect(failures.get(file)).toBe(reason);
}), 60_000);

test("a repository named profile permits the canonical manifest and refuses the same identity elsewhere", () => inProfileInstall(async () => {
  const a = sample(1), b = sample(2);
  await install([a, b]);
  recordProjectRemote({ project: "repo-" + "3".repeat(32), canonicalRemote: "forge.invalid/fixtures/profile" });
  const ports = answer(row => row.text === a.rule ? { text: "Inspect the profile trays.", target: "builder", disposition: "rewrite" } : keep(row));
  const preview = await (await publicationAction(clean, ports)).json();
  expect(preview.rows.find((row: ReviewRow) => row.id === a.id)).toMatchObject({ disposition: "drop", reason: "project_identity" });
  expect(preview.changes.map((change: { after: { id: string } }) => change.after.id)).toEqual([b.id]);
  const { repo, head } = await publicationSource();
  const privacy = publicationPrivacy(await repo.profileTree(head));
  const manifest = JSON.stringify(preview.manifest, null, 2) + "\n";
  const failures = await writtenGate(new Map([["profile.json", manifest], ["copy.json", manifest],
    ["control.md", "Inspect the profile trays.\n"]]), privacy, new Map());
  expect(failures.has("profile.json")).toBe(false);
  expect(failures.get("copy.json")).toBe("project_identity");
  expect(failures.get("control.md")).toBe("project_identity");
  const altered = JSON.stringify({ ...preview.manifest, name: "profile" }, null, 2) + "\n";
  expect((await writtenGate(new Map([["profile.json", altered]]), privacy, new Map())).get("profile.json")).toBe("project_identity");
}), 60_000);

test("a Ukrainian review drops a project-specific machine move and retains the generic rule", () => inProfileInstall(async () => {
  const a = { ...sample(1), rule: "Перевіряйте порядок зразків перед обробкою." };
  const b = { ...sample(2), rule: "Звіряйте кількість деталей після сортування." };
  await install([a, b], "uk");
  const ports = answer(row => row.text === a.rule
    ? { text: "Перед роботою з цим проєктом звіряйте кількість зразків.", target: "machine", disposition: "move" } : keep(row));
  const preview = await (await publicationAction(clean, ports)).json();
  expect(preview.rows.find((row: ReviewRow) => row.id === a.id)).toMatchObject({
    after: null, publicText: null, reason: "LESSON_WRONG_LEVEL", disposition: "drop",
  });
  const published = publicFiles(preview.rows, JSON.stringify(preview.manifest));
  expect(published.size).toBe(2);
  expect([...published.keys()].some(file => file.startsWith("machine/"))).toBe(false);
  expect(preview.changes.map((change: { after: { id: string } }) => change.after.id)).toEqual([b.id]);
}), 60_000);

test("review hash, current source, owner drops, bundle contents and stop bind each approval", () => inProfileInstall(async root => {
  const a = sample(1), b = sample(2, "machine");
  await install([a, b]);
  const ports = answer(keep);
  const first = await (await publicationAction(clean, ports)).json();
  const approve = { action: "publish" as const, review: first.review, hash: first.hash };
  await expect(publicationAction({ ...approve, hash: "0".repeat(64) }, ports)).rejects.toThrow("clean_again");
  const reduced = await (await publicationAction({ ...approve, action: "drop", ids: [a.id] }, ports)).json();
  expect(reduced.hash).not.toBe(first.hash);
  await expect(publicationAction(approve, ports)).rejects.toThrow("clean_again");
  await writeFile(path.join(root, "shared.bundle"), Buffer.from(await (await publicationAction({ ...approve, hash: reduced.hash }, ports)).arrayBuffer()));
  git(root, "clone", "-q", "-b", "main", "shared.bundle", "copy");
  const copy = path.join(root, "copy");
  expect(git(copy, "rev-list", "--count", "HEAD")).toBe("1");
  const paths = git(copy, "ls-files").split("\n");
  expect(paths).toHaveLength(2);
  expect(paths[0]).toMatch(/^machine\/r_[a-f0-9]{16}\.md$/u);
  expect(await readFile(path.join(copy, paths[0]), "utf8")).toContain("\n---\n" + b.rule + "\n");
  expect(JSON.parse(await readFile(path.join(copy, "profile.json"), "utf8"))).toEqual({
    format: "delegatus.memory-profile", version: 2, visibility: "public", language: "en", license: "CC0-1.0", published: "2026-05",
  });
  expect(git(copy, "show", "--format=", "HEAD")).not.toContain(b.why);
  await expect(publicationAction({ ...approve, hash: reduced.hash }, ports)).rejects.toThrow("clean_again");
  const next = await (await publicationAction(clean, ports)).json();
  expect(next.changes).toEqual([{ before: null, after: { id: a.id, text: a.rule, scope: a.scope } }]);
  await setExclusion(b.id, true);
  await expect(publicationAction({ ...approve, review: next.review, hash: next.hash }, ports)).rejects.toThrow("clean_again");
  const current = await (await publicationAction(clean, ports)).json();
  expect(await (await publicationAction({ action: "stop" })).json()).toMatchObject({ stopped: true });
  await expect(publicationAction({ ...approve, review: current.review, hash: current.hash }, ports)).rejects.toThrow("clean_again");
}), 60_000);

test("a fixture forge must confirm visibility at push time and only approved public commits reach the remote", () => inProfileInstall(async root => {
  const target = { kind: "repository" as const, url: "https://github.com/fixtures/public-tiles.git" };
  const privateUrl = "git@" + "github.com:fixtures/PUBLIC-TILES.git";
  let visible = true, reads = 0;
  const request = async () => {
    reads++;
    return Response.json({ private: !visible, visibility: visible ? "public" : "private", full_name: "fixtures/public-tiles" });
  };
  await expect(checkTarget(target, [privateUrl], request)).rejects.toThrow("private_profile_remote");
  expect(reads).toBe(0);
  const repo = path.join(root, "public.git");
  git(root, "init", "--bare", "--initial-branch=main", "--template=", repo);
  const a = sample(1), b = sample(2, "project:" + project);
  await install([a, b]);
  const ports = { ...answer(row => row.level === "project"
    ? { text: "Put the square samples together.", target: "machine", disposition: "move" } : keep(row)),
    request, transport: () => repo };
  const binding = await publicationSource();
  git(binding.repo.directory, "remote", "add", "origin", privateUrl);
  await expect(publicationAction({ ...clean, target }, ports)).rejects.toThrow("private_profile_remote");
  git(binding.repo.directory, "remote", "remove", "origin");
  const first = await (await publicationAction({ ...clean, target }, ports)).json();
  const approve = { action: "publish" as const, review: first.review, hash: first.hash };
  expect(git(repo, "for-each-ref")).toBe("");
  visible = false;
  await expect(publicationAction(approve, ports)).rejects.toThrow("repository_not_public");
  expect(git(repo, "for-each-ref")).toBe("");
  visible = true;
  const journal = path.join(process.env.LLV_STATE_DIR!, "profiles", binding.profileId + ".publication.json");
  const beforePush = await readFile(journal);
  await publicationAction(approve, ports);
  const pushed = git(repo, "rev-parse", "main");
  // Restart from the exact record retained if Git succeeded just before the receipt write.
  await writeFile(journal, beforePush);
  await publicationAction(approve, ports);
  expect(git(repo, "rev-parse", "main")).toBe(pushed);
  const update = await (await publicationAction({ ...clean, target, levels: ["globalRole", "project"] }, ports)).json();
  expect(update.changes).toEqual([{ before: null, after: { id: b.id, text: "Put the square samples together.", scope: "machine" } }]);
  await publicationAction({ ...approve, review: update.review, hash: update.hash }, ports);
  expect(git(repo, "rev-list", "--count", "main")).toBe("2");
  const identity = controllerCommitIdentityEnv();
  for (const sha of git(repo, "rev-list", "main").split("\n")) {
    const raw = git(repo, "cat-file", "commit", sha);
    for (const [key, name, email] of [["author", identity.GIT_AUTHOR_NAME, identity.GIT_AUTHOR_EMAIL],
      ["committer", identity.GIT_COMMITTER_NAME, identity.GIT_COMMITTER_EMAIL]]) {
      const line = raw.split("\n").find(text => text.startsWith(key + " "));
      expect(line).toBe(`${key} ${name} <${email}> ${Date.parse(at) / 1000} +0000`);
    }
    expect(raw.split("\n\n")[1]).toBe("Publish memory profile");
    for (const value of ["Private tile shelf", project, "violet-loom", a.why, b.why]) expect(raw).not.toContain(value);
  }
  await publicationAction({ action: "stop" });
  expect(git(repo, "rev-list", "--count", "main")).toBe("2");
}), 60_000);

test.each([
  { url: "https://forge.invalid/fixtures/tiles.git", api: "https://forge.invalid/api/v4/projects/fixtures%2Ftiles", github: false },
  { url: "ssh://git@" + "ssh.github.com:443/fixtures/tiles.git", api: "https://api.github.com/repos/fixtures/tiles", github: true },
])("visibility and repository identity must hold at review and immediately before push for $url", fixture => inProfileInstall(async root => {
  const target = { kind: "repository" as const, url: fixture.url };
  const repo = path.join(root, "tiles.git");
  git(root, "init", "--bare", "--template=", repo);
  await install([sample(1)]);
  const publicBody = fixture.github ? { private: false, full_name: "fixtures/tiles" }
    : { path_with_namespace: "fixtures/tiles", http_url_to_repo: fixture.url };
  let visibility = "private";
  const requested: string[] = [];
  const ports = { ...answer(keep), transport: () => repo, request: async (url: string) => {
    requested.push(url);
    return Response.json({ ...publicBody, visibility, ...(fixture.github ? { private: visibility !== "public" } : {}) });
  } };
  await expect(publicationAction({ ...clean, target }, ports)).rejects.toThrow("repository_not_public");
  expect(git(repo, "for-each-ref")).toBe("");
  await expect(checkTarget(target, [], async () => new Response(null, { status: 404 }))).rejects.toThrow("repository_not_public");
  await expect(checkTarget(target, [], async () => Response.json({
    ...publicBody, visibility: "public", full_name: "fixtures/other", http_url_to_repo: "https://forge.invalid/fixtures/other.git",
  }))).rejects.toThrow("repository_not_public");
  visibility = "public";
  const preview = await (await publicationAction({ ...clean, target }, ports)).json();
  const approve = { action: "publish" as const, review: preview.review, hash: preview.hash };
  const result = publicationAction(approve, { ...ports, transport: () => {
    // Revoke visibility after the first publication read, while Git prepares the commit.
    visibility = "private";
    return repo;
  } });
  await expect(result).rejects.toThrow("repository_not_public");
  expect(requested).toEqual(Array(4).fill(fixture.api));
  expect(git(repo, "for-each-ref")).toBe("");
}), 60_000);

test("an SSH destination mapping cannot receive the tree approved for the HTTPS repository", () => inProfileInstall(async root => {
  const target = { kind: "repository" as const, url: "git@" + "github.com:fixtures/public-tiles.git" };
  const checked = path.join(root, "checked.git"), privateRepo = path.join(root, "other.git");
  for (const repo of [checked, privateRepo]) git(root, "init", "--bare", "--template=", repo);
  await install([sample(1)]);
  const https = "https://github.com/fixtures/public-tiles.git";
  const ports = { ...answer(keep), request: async () => Response.json({
    private: false, visibility: "public", full_name: "fixtures/public-tiles",
  }), transport: (url: string) => url === https ? checked : privateRepo };
  const preview = await (await publicationAction({ ...clean, target }, ports)).json();
  const result = await (await publicationAction({ action: "publish", review: preview.review, hash: preview.hash }, ports)).json();
  expect(git(checked, "rev-parse", "main")).toBe(result.commit);
  expect(git(privateRepo, "for-each-ref")).toBe("");
}), 60_000);

test("machine fingerprints withhold input before the model and remove rewritten output before approval", () => inProfileInstall(async root => {
  const label = "mottled porcelain";
  const fingerprint = path.join(await realpath(root), "marks.json");
  const prior = process.env.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE;
  try {
    const { sha256 } = await import("./privacy");
    const needle = label.replaceAll(" ", "");
    await writeFile(fingerprint, JSON.stringify({ schemaVersion: 1, normalization: "nfkc-lower-alnum-v1",
      fingerprints: [{ length: needle.length, sha256: sha256(needle) }] }));
    process.env.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE = fingerprint;
    const a = sample(1), b = sample(2), c = { ...sample(3), rule: "Use " + label + " pieces." };
    await install([a, b, c]);
    const ports = answer(row => row.text === a.rule ? { text: "Place " + label + " in the tray.", target: "builder", disposition: "rewrite" } : keep(row));
    const diff = await (await publicationAction(clean, ports)).json();
    expect(ports.observed.map(row => row.text).sort()).toEqual([a.rule, b.rule].sort());
    for (const row of [a, c]) expect(diff.rows.find((item: ReviewRow) => item.id === row.id)).toMatchObject({
      reason: "known_value", publicText: null, disposition: "drop",
    });
    expect(diff.changes.map((change: { after: { id: string } }) => change.after.id)).toEqual([b.id]);
    const newLabel = b.rule.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
    await writeFile(fingerprint, JSON.stringify({ schemaVersion: 1, normalization: "nfkc-lower-alnum-v1",
      fingerprints: [{ length: newLabel.length, sha256: sha256(newLabel) }] }));
    await expect(publicationAction({ action: "publish", hash: diff.hash, review: diff.review }, ports)).rejects.toThrow("clean_again");
    await writeFile(fingerprint, JSON.stringify({ schemaVersion: 1, normalization: "nfkc-lower-alnum-v1", fingerprints: [] }));
    await expect(publicationAction(clean, ports)).rejects.toThrow("privacy_gate_unavailable");
  } finally {
    if (prior === undefined) delete process.env.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE;
    else process.env.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE = prior;
  }
}), 60_000);
