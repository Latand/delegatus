import { expect, test } from "bun:test";
import { manifest, mergeManifests, parseManifest, parseProfileTree, parseRule, ProfileError, writeRule } from "./format";

const id = "r_" + "0".repeat(16);
const row = { id, why: "Example: the blue square has two edges in view.", rule: "Count the sides of the blue square." };
const project = "dir-" + "a".repeat(32);
const profile = manifest("Example", "uk", { [project]: { name: "Squares", kind: "dir" } });

test("merges independent manifest fields and refuses competing changes to a project", () => {
  const renamed = manifest("Shapes", "uk", profile.projects);
  const removed = manifest("Example", "en", {});
  expect(mergeManifests(profile, renamed, removed)).toEqual(manifest("Shapes", "en", {}));
  const relabel = (name: string) => manifest("Example", "uk", { [project]: { name, kind: "dir" } });
  expect(mergeManifests(profile, relabel("Tiles"), relabel("Tiles"))).toEqual(relabel("Tiles"));
  expect(() => mergeManifests(profile, relabel("Tiles"), removed)).toThrow("profile_merge_required");
  expect(() => mergeManifests(profile, relabel("Tiles"), relabel("Trays"))).toThrow("profile_merge_required");
});

test.each(["machine", "role:*:builder", `project:${project}`, `role:${project}:architect`])("decodes writer output for %s", scope => {
  const file = writeRule(scope, row);
  const tree = parseProfileTree([["profile.json", JSON.stringify(profile)], [file.path, file.text]]);
  expect(tree.rules.get(id)).toEqual({ scope, ...row });
  expect(tree.profile).toEqual(profile);
});
test("counts supplementary code points and preserves an empty reason", () => {
  const file = writeRule("machine", { ...row, why: "", rule: "🟦".repeat(300) });
  expect(parseRule(file.path, file.text).rule).toBe("🟦".repeat(300));
  for (const invalid of [{ rule: "🟦".repeat(301) }, { why: "🟦".repeat(161) }, { rule: "one\ntwo" }, { why: "one\ntwo" }]) {
    expect(() => writeRule("machine", { ...row, ...invalid })).toThrow(ProfileError);
  }
});
test("refuses malformed paths, fields, duplicate ids and undeclared projects", () => {
  const file = writeRule("machine", row);
  for (const path of ["roles/reviewer/all-projects", "roles/builder/all-projects/../machine", "member:sample", "projects/display-name", "machine/extra"]) {
    expect(() => parseRule(`${path}/${id}.md`, file.text)).toThrow("invalid_file");
  }
  for (const text of [file.text.replace("why: ", "source: "), file.text.replace(id, "r_other"), file.text + "extra\n"]) {
    expect(() => parseRule(file.path, text)).toThrow("invalid_file");
  }
  expect(() => parseProfileTree([["profile.json", JSON.stringify(profile)], [file.path, file.text], [`projects/${project}/${id}.md`, file.text]])).toThrow("invalid_file");
  expect(() => parseProfileTree([["profile.json", JSON.stringify({ ...profile, projects: {} })], [`projects/${project}/${id}.md`, file.text]])).toThrow("invalid_file");
  expect(() => parseProfileTree([[file.path, file.text]])).toThrow("invalid_file");
});
test("names the invalid manifest and distinguishes a newer version", () => {
  for (const input of ["{", JSON.stringify({ ...profile, license: "sample" }), JSON.stringify({ ...profile, visibility: "public" })]) {
    expect(() => parseManifest(input)).toThrow("invalid_file");
  }
  for (const name of [" \r\n ", "x".repeat(513)]) {
    expect(() => parseManifest(JSON.stringify({ ...profile, projects: { [project]: { kind: "dir", name } } }))).toThrow("invalid_file");
  }
  expect(() => parseManifest(JSON.stringify({ ...profile, version: 3 }))).toThrow("newer_format");
});
