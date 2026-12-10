import { expect, test } from "bun:test";
import { verifyPackInventory } from "./verify-pack-inventory";

const standalone = "package/dist/standalone";
const nextOutput = `${standalone}/.next`;
const prepare = [
  "package/package.json",
  "package/bin/cli.mjs",
  `${standalone}/server.js`,
  `${nextOutput}/server/chunks/123.js`,
  `${nextOutput}/static/chunks/app/(team)/page-0123456789abcdef.js`,
  `${nextOutput}/static/abcdefghijklmnopqrstu/_buildManifest.js`,
  `${nextOutput}/static/abcdefghijklmnopqrstu/_ssgManifest.js`,
].join("\n");

test("allows a subset of the prepare inventory and generated Next JavaScript paths", () => {
  const packed = [
    "package/package.json",
    `${standalone}/server.js`,
    `${nextOutput}/server/chunks/456.js`,
    `${nextOutput}/static/chunks/app/(team)/page-fedcba9876543210.js`,
    `${nextOutput}/static/abcdefghijklmnopqrstu/_buildManifest.js`,
    `${nextOutput}/static/abcdefghijklmnopqrstu/_ssgManifest.js`,
  ].join("\n");
  expect(() => verifyPackInventory(prepare, packed)).not.toThrow();
});

test("reports checkout markers even when the prepare archive also contains them", () => {
  const contaminated = [
    prepare,
    `${standalone}/workflow-source/src/index.ts`,
    `${standalone}/other-checkout/.git`,
  ].join("\n");
  expect(() => verifyPackInventory(contaminated, contaminated)).toThrow([
    'Nested repository checkout path: "dist/standalone/other-checkout/.git"',
    'Nested repository checkout path: "dist/standalone/workflow-source/src/index.ts"',
  ].join("\n"));
});

test("reports additions outside prepare and near misses in the generated paths", () => {
  const packed = [
    prepare,
    "package/dist/new-bundle.mjs",
    `${nextOutput}/static/chunks/app/src.ts`,
    `${nextOutput}/server/chunks/other/456.js`,
    `${nextOutput}/static/abcdefghijklmnopqrstu/extra.js`,
  ].join("\n");
  expect(() => verifyPackInventory(prepare, packed)).toThrow([
    'Path absent from the prepare archive: "dist/new-bundle.mjs"',
    'Path absent from the prepare archive: "dist/standalone/.next/server/chunks/other/456.js"',
    'Path absent from the prepare archive: "dist/standalone/.next/static/abcdefghijklmnopqrstu/extra.js"',
    'Path absent from the prepare archive: "dist/standalone/.next/static/chunks/app/src.ts"',
  ].join("\n"));
});

test("generated Next filenames need a one-for-one prepared counterpart", () => {
  const packed = [
    "package/package.json",
    "package/bin/cli.mjs",
    `${standalone}/server.js`,
    `${nextOutput}/server/chunks/456.js`,
    `${nextOutput}/server/chunks/789.js`,
    `${nextOutput}/static/chunks/app/(team)/page-fedcba9876543210.js`,
    `${nextOutput}/static/chunks/app/(team)/unreviewed-fedcba9876543210.js`,
    `${nextOutput}/static/zyxwvutsrqponmlkjihgf/_buildManifest.js`,
    `${nextOutput}/static/zyxwvutsrqponmlkjihgf/_ssgManifest.js`,
  ].join("\n");
  expect(() => verifyPackInventory(prepare, packed)).toThrow([
    `Path absent from the prepare archive: ${JSON.stringify("dist/standalone/.next/server/chunks/789.js")}`,
    `Path absent from the prepare archive: ${JSON.stringify("dist/standalone/.next/static/chunks/app/(team)/unreviewed-fedcba9876543210.js")}`,
  ].join("\n"));
});

test("a matching generated Next path cannot be reused for a second packed file", () => {
  const packed = [
    "package/package.json",
    "package/bin/cli.mjs",
    `${standalone}/server.js`,
    `${nextOutput}/server/chunks/456.js`,
    `${nextOutput}/static/chunks/app/(team)/page-fedcba9876543210.js`,
    `${nextOutput}/static/chunks/app/(team)/page-aaaaaaaaaaaaaaaa.js`,
  ].join("\n");
  expect(() => verifyPackInventory(prepare, packed)).toThrow("Path absent from the prepare archive:");
});

test("refuses a missing prepare inventory and paths that escape the package root", () => {
  expect(() => verifyPackInventory("", prepare)).toThrow("prepare archive inventory is missing package/package.json");
  expect(() => verifyPackInventory(prepare, `${prepare}\npackage/../outside.js`))
    .toThrow('Invalid path in packed archive inventory: "package/../outside.js"');
});
