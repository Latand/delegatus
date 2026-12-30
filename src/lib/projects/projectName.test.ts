import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { registerRetainedProjectCatalog } from "@/lib/scanner/retainedProjectCatalog";
import { persistProjectAliases, recordProjectRemote } from "./aliases";
import { createManualProject, resetProjectCurationForTests } from "./curation";
import { projectAliasStore } from "./persistence";
import { setProjectPresentation } from "./presentation";
import { distinctProjectLabels, projectLabelOf, projectNamer } from "./projectName";
import { legatusProjectKey } from "./serviceProject";

const KEY = `repo-${"1".repeat(32)}`, OTHER = `repo-${"2".repeat(32)}`, THIRD = `dir-${"3".repeat(32)}`;
let root: string;
let previous: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "project-name-"));
  previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  resetProjectCurationForTests();
  registerRetainedProjectCatalog(() => null);
});
afterEach(() => {
  registerRetainedProjectCatalog(() => null);
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

test("a better source replaces a worse one, from the placeholder up to the operator's name", async () => {
  expect(projectLabelOf(KEY, "en")).toBe("Unnamed project");
  expect(projectLabelOf(KEY, "uk")).toBe("Проєкт без назви");
  // The scanner names a project it cannot name after its key: only its folder counts.
  registerRetainedProjectCatalog(() => [{ project: KEY, displayName: KEY, projectRoot: "/srv/drafts/tide-tables" }]);
  expect(projectLabelOf(KEY, "en")).toBe("tide-tables");
  recordProjectRemote({ project: KEY, canonicalRemote: "github.com/example/lantern-shop" });
  expect(projectLabelOf(KEY, "en")).toBe("lantern-shop");
  registerRetainedProjectCatalog(() => [{ project: KEY, displayName: "Quarry Notes", projectRoot: "/srv/drafts/tide-tables" }]);
  expect(projectLabelOf(KEY, "en")).toBe("Quarry Notes");
  expect(persistProjectAliases([{ source: KEY, target: KEY, displayName: "Harbor" }])).toBe(true);
  expect(projectLabelOf(KEY, "en")).toBe("Harbor");
  await setProjectPresentation(KEY, { name: "Harbor Board" }, "operator");
  expect(projectLabelOf(KEY, "uk")).toBe("Harbor Board");
});

test("a manual project's name stands above the scanner's and below a stored alias", () => {
  const folder = path.join(root, "widgets-folder"); fs.mkdirSync(folder);
  const created = createManualProject("Manual Widgets", folder);
  if (!created.ok) throw new Error(created.code);
  const project = created.entry.project;
  registerRetainedProjectCatalog(() => [{ project, displayName: "Scanned Widgets", projectRoot: folder }]);
  expect(projectLabelOf(project, "en")).toBe("Manual Widgets");
  expect(persistProjectAliases([{ source: project, target: project, displayName: "Stored Widgets" }])).toBe(true);
  expect(projectLabelOf(project, "en")).toBe("Stored Widgets");
});

test("the service seat reads Legatus and a stored key is never a name", () => {
  expect(projectLabelOf(legatusProjectKey("fixture-install"), "uk")).toBe("Legatus");
  expect(persistProjectAliases([{ source: KEY, target: KEY, displayName: OTHER }])).toBe(true);
  expect(projectNamer().name(KEY)).toBeNull();
});

test("a name follows a project to its current key", () => {
  projectAliasStore.mutate(path.join(process.env.LLV_STATE_DIR!, "project-aliases.json"), current => ({
    next: { ...current, aliases: { ...current.aliases, [THIRD]: KEY } }, result: undefined }));
  registerRetainedProjectCatalog(() => [{ project: THIRD, displayName: "Quarry Notes" }]);
  expect(projectLabelOf(KEY, "en")).toBe("Quarry Notes");
  expect(projectLabelOf(THIRD, "en")).toBe("Quarry Notes");
});

test("an unreadable store loses its own names only", () => {
  recordProjectRemote({ project: KEY, canonicalRemote: "github.com/example/lantern-shop" });
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "project-presentation.json"), "not json");
  expect(projectLabelOf(KEY, "en")).toBe("lantern-shop");
});

test("names two projects share are told apart by folder, then by number, within the length asked for", () => {
  const long = "Lighthouse ".repeat(8).trim();
  registerRetainedProjectCatalog(() => [
    { project: KEY, displayName: long, projectRoot: "/srv/pier/lights" }, { project: OTHER, displayName: long, projectRoot: "/srv/quay/lights" },
  ]);
  const nameless = [`repo-${"8".repeat(32)}`, `repo-${"9".repeat(32)}`];
  const labels = distinctProjectLabels([KEY, OTHER, ...nameless], "uk", 64);
  expect([labels.get(KEY)!.endsWith(" · pier/lights"), labels.get(OTHER)!.endsWith(" · quay/lights")]).toEqual([true, true]);
  expect(nameless.map(project => labels.get(project))).toEqual(["Проєкт без назви", "Проєкт без назви (2)"]);
  expect(Math.max(...[...labels.values()].map(label => [...label].length))).toBeLessThanOrEqual(64);
  // The list's own order does not move a number.
  expect(distinctProjectLabels([...nameless].reverse(), "uk").get(nameless[0]!)).toBe("Проєкт без назви");
});
