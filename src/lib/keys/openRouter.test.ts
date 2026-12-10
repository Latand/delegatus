import { afterEach, beforeEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { OPENROUTER_KEY_ENV, openRouterKeyPath, readOpenRouterApiKey, writeOpenRouterApiKey } from "./openRouter";

/* The shared OpenRouter key's own writer and reader, which memory's selection uses. */

const previous = { ...process.env };
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-openrouter-key-"));
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENROUTER_API_KEY;
});
afterEach(() => {
  for (const key of ["XDG_CONFIG_HOME", "OPENROUTER_API_KEY"]) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

/* Openly fake markers: none of them is, or was copied from, a real key. */
const placeholder = (name: string) => `NOT-A-REAL-KEY ${name}`;

test("the environment wins over the file, and an absent key reads as none", () => {
  const stored = placeholder("stored"), exported = placeholder("exported");
  expect(readOpenRouterApiKey()).toBeNull();
  expect(writeOpenRouterApiKey(stored)).toBe(true);
  expect(readOpenRouterApiKey()).toBe(stored);
  expect(readOpenRouterApiKey({ [OPENROUTER_KEY_ENV]: ` ${exported} ` })).toBe(exported);
});

test("replacing a symlink leaves its target intact and closes permissive old files", () => {
  const filename = openRouterKeyPath();
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const target = path.join(root, "untouched"); fs.writeFileSync(target, placeholder("old"));
  fs.symlinkSync(target, filename);
  expect(writeOpenRouterApiKey(placeholder("new"))).toBe(true);
  expect(fs.readFileSync(target, "utf8")).toBe(placeholder("old"));
  expect(fs.lstatSync(filename).isSymbolicLink()).toBe(false);
  fs.chmodSync(filename, 0o644);
  expect(writeOpenRouterApiKey(placeholder("newer"))).toBe(true);
  expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
});

test("a write that cannot land says so and leaves no temporary file", () => {
  const filename = openRouterKeyPath();
  fs.mkdirSync(filename, { recursive: true });
  expect(writeOpenRouterApiKey(placeholder("unwritable"))).toBe(false);
  expect(fs.readdirSync(path.dirname(filename)).some(name => name.endsWith(".tmp"))).toBe(false);
});

test("the next write removes interrupted secret-bearing temporary files", () => {
  const filename = openRouterKeyPath(), directory = path.dirname(filename);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(filename + "." + crypto.randomUUID() + ".tmp", placeholder("crash"), { mode: 0o600 });
  expect(writeOpenRouterApiKey(placeholder("current"))).toBe(true);
  expect(fs.readdirSync(directory)).toEqual(["openrouter-api-key"]);
  expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
});
