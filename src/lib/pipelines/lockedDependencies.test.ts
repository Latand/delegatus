import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PRESERVED_DEPENDENCIES_MS, prunePreservedDependencies } from "./lockedDependencies";

const NOW = Date.UTC(2031, 5, 1, 12);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    // The store leaves installed packages read-only; restore write access to clean up.
    fs.chmodSync(root, 0o700);
    for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
      try { const target = path.join(root, entry); if (!fs.lstatSync(target).isSymbolicLink()) fs.chmodSync(target, 0o700); } catch { /* gone */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function store() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-preserved-deps-")); roots.push(root);
  const cache = path.join(root, "v4"); fs.mkdirSync(cache);
  const preserved = (name: string, ageMs: number, contents: (directory: string) => void) => {
    const directory = path.join(cache, name); fs.mkdirSync(directory);
    contents(directory);
    const at = new Date(NOW - ageMs); fs.utimesSync(directory, at, at);
    return directory;
  };
  const modules = (directory: string) => {
    const file = path.join(directory, "node_modules/pkg/index.js");
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "module.exports = 1;\n");
    // Installed packages are read-only in the shared store.
    fs.chmodSync(file, 0o444); fs.chmodSync(path.dirname(file), 0o555);
  };
  return { root, cache, preserved, modules };
}

test("a day-old moved node_modules is removed; a young one, a foreign file or a link stays", async () => {
  const { root, cache, preserved, modules } = store();
  const old = preserved("preserved-AbC123", PRESERVED_DEPENDENCIES_MS + 1, modules);
  const empty = preserved("preserved-empty1", PRESERVED_DEPENDENCIES_MS + 1, () => {});
  const young = preserved("preserved-young1", PRESERVED_DEPENDENCIES_MS - 60_000, modules);
  const foreign = preserved("preserved-extra1", 2 * PRESERVED_DEPENDENCIES_MS, directory => {
    modules(directory); fs.writeFileSync(path.join(directory, "notes.txt"), "operator note\n");
  });
  const outside = path.join(root, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "keep"), "keep\n");
  const linked = preserved("preserved-link01", 2 * PRESERVED_DEPENDENCIES_MS, directory => fs.symlinkSync(outside, path.join(directory, "node_modules")));
  const graph = path.join(cache, "a".repeat(64)); fs.mkdirSync(graph);
  const unrelated = preserved("preserved-not-a-store-name", 2 * PRESERVED_DEPENDENCIES_MS, modules);

  expect(await prunePreservedDependencies(cache, NOW, () => {})).toBe(2);
  expect(fs.existsSync(old)).toBeFalse();
  expect(fs.existsSync(empty)).toBeFalse();
  for (const kept of [young, foreign, linked, graph, unrelated]) expect(fs.existsSync(kept)).toBeTrue();
  expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("keep\n");
});

test("a lost writer fence stops the cleanup before the next removal", async () => {
  const { cache, preserved, modules } = store();
  const first = preserved("preserved-first1", 2 * PRESERVED_DEPENDENCIES_MS, modules);
  const second = preserved("preserved-secnd1", 2 * PRESERVED_DEPENDENCIES_MS, modules);
  let checks = 0;
  const fence = () => { if (++checks > 1) throw new Error("dependency writer changed"); };
  await expect(prunePreservedDependencies(cache, NOW, fence)).rejects.toThrow("dependency writer changed");
  expect(fs.existsSync(first)).toBeTrue();
  expect(fs.existsSync(second)).toBeTrue();
});

test("an absent store has nothing to remove", async () => {
  const { root } = store();
  expect(await prunePreservedDependencies(path.join(root, "absent"), NOW, () => {})).toBe(0);
});
