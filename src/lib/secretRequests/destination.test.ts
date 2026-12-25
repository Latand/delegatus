import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createManualProject } from "@/lib/projects/curation";
import { projectForCwd } from "@/lib/scanner/describe";
import { resetProjectDirectoryCacheForTests } from "@/lib/scanner/projectDirectories";
import { resolveSecretDestination, SecretDestinationOutsideRoots } from "./destination";
import type { SecretRefusal } from "./types";

let root: string;
let project: string;
let folder: string;
let other: string;
let state: string;
const names = ["HOME", "LLV_STATE_DIR", "XDG_CONFIG_HOME", "CODEX_HOME", "LLV_SECRET_ROOTS", "LLV_DOCKER_NSENTER_SHIMS"] as const;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const name of names) saved.set(name, process.env[name]);
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "secret-destination-")));
  folder = path.join(root, "project");
  other = path.join(root, "other");
  state = path.join(folder, "state");
  for (const dir of [folder, other, state, "home", "other/.config", "other/tool"]) fs.mkdirSync(path.resolve(root, dir));
  Object.assign(process.env, {
    HOME: path.join(root, "home"), LLV_STATE_DIR: state, XDG_CONFIG_HOME: path.join(other, ".config"),
    CODEX_HOME: path.join(other, "tool"),
  });
  delete process.env.LLV_SECRET_ROOTS;
  delete process.env.LLV_DOCKER_NSENTER_SHIMS;
  fs.writeFileSync(path.join(state, "project-catalog.json"), JSON.stringify({
    version: 2, resolutionVersion: 4, files: { a: { cwd: folder, projectRoot: folder }, b: { cwd: other, projectRoot: other } },
  }));
  resetProjectDirectoryCacheForTests();
  project = projectForCwd(folder)!;
});

afterEach(() => {
  for (const name of names) {
    const old = saved.get(name);
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  }
  resetProjectDirectoryCacheForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

const file = (filename: string, replace = false) => resolveSecretDestination(project, { kind: "file", path: filename, replace });
const rejects = (filename: string, code: SecretRefusal, replace = false) => expect(file(filename, replace)).rejects.toMatchObject({ code });

test("uses only the selected project's paths and drops broad roots", async () => {
  await rejects("relative", "secret_destination_outside_roots");
  await rejects(folder + "/../other/entry", "secret_destination_outside_roots");
  await rejects(path.join(other, "entry"), "secret_destination_outside_roots");
  expect((await file(path.join(folder, "entry"))).destination).toMatchObject({ git: "outside-repository", effect: "file-create" });

  process.env.LLV_SECRET_ROOTS = [root, process.env.HOME, other].join(":");
  await rejects(path.join(root, "entry"), "secret_destination_outside_roots");
  await rejects("~/entry", "secret_destination_outside_roots");
  expect((await file(path.join(other, "entry"))).destination.path).toBe(path.join(other, "entry"));

  const child = path.join(process.env.HOME!, "selected");
  fs.mkdirSync(child);
  process.env.LLV_SECRET_ROOTS = child;
  expect((await file("~/selected/entry")).destination.path).toBe(path.join(child, "entry"));
});

test("a registered manual root is admitted for its own project", async () => {
  const manual = path.join(root, "manual");
  fs.mkdirSync(manual);
  const entry = createManualProject("Manual project", manual);
  expect(entry.ok).toBe(true);
  if (!entry.ok) throw new Error("fixture registration failed");
  const filename = path.join(manual, "entry");
  await rejects(filename, "secret_destination_outside_roots");
  expect((await resolveSecretDestination(entry.entry.project, { kind: "file", path: filename })).destination.path).toBe(filename);
});

test("resolves parent links inside the roots and refuses escaping or final links", async () => {
  const nested = path.join(folder, "nested");
  fs.mkdirSync(nested);
  fs.symlinkSync(nested, path.join(folder, "inside"), "dir");
  fs.symlinkSync(other, path.join(folder, "outside"), "dir");
  fs.symlinkSync(path.join(nested, "missing"), path.join(folder, "leaf"));
  await rejects(path.join(folder, "outside", "entry"), "secret_destination_link");
  await rejects(path.join(folder, "leaf"), "secret_destination_link", true);
  expect((await file(path.join(folder, "inside", "entry"))).destination.path).toBe(path.join(nested, "entry"));
});

test("resolves a parent link from one authorized root into another authorized root", async () => {
  process.env.LLV_SECRET_ROOTS = other;
  const alias = path.join(folder, "alias");
  fs.symlinkSync(other, alias, "dir");

  const resolved = await file(path.join(alias, "entry"));
  expect(resolved.destination.path).toBe(path.join(other, "entry"));
  expect(resolved.destination.authorizedRoot).toEqual({
    path: other,
    identity: { device: String(fs.statSync(other).dev), inode: String(fs.statSync(other).ino) },
  });

  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.unlinkSync(alias);
  fs.symlinkSync(outside, alias, "dir");
  await rejects(path.join(alias, "refused"), "secret_destination_link");
});

test("a recorded project root cannot be redirected into another registered project", async () => {
  const entry = path.join(folder, "recorded-entry");
  const initial = await resolveSecretDestination(project, { kind: "file", path: entry });
  const moved = path.join(root, "project-moved");
  fs.renameSync(folder, moved);
  fs.symlinkSync(other, folder, "dir");
  await expect(resolveSecretDestination(project, { kind: "file", path: entry }))
    .rejects.toMatchObject({ code: "secret_destination_outside_roots" });
  expect(initial.destination.authorizedRoot).toEqual({
    path: folder,
    identity: { device: String(fs.statSync(moved).dev), inode: String(fs.statSync(moved).ino) },
  });
});

test("vetoes private areas even beneath admitted roots and refuses unsafe names", async () => {
  process.env.LLV_SECRET_ROOTS = other;
  const fenced = path.join(folder, "fenced");
  fs.mkdirSync(fenced);
  fs.symlinkSync(fenced, path.join(state, "done-media"), "dir");
  for (const filename of [
    path.join(state, "entry"), path.join(state, "scratch", "entry"), path.join(state, "prototype-reviews", "entry"),
    path.join(other, "tool", "entry"), path.join(other, ".config", "entry"), path.join(fenced, "entry"),
  ]) await rejects(filename, "secret_destination_private");
  for (const name of [".git", ".git/config", "unsafe\rname", "unsafe\u0085name", "unsafe\u202ename", "unsafe\u2066name"]) {
    await rejects(path.join(folder, name), "secret_destination_name");
  }
  await rejects(path.join(folder, "missing", "entry"), "secret_parent_missing");
});

const put = (name: string, size = 1, mode = 0o600) => {
  const filename = path.join(folder, name);
  fs.writeFileSync(filename, Buffer.alloc(size), { mode });
  fs.chmodSync(filename, mode);
  return filename;
};

test("checks permission, type and replacement eligibility", async () => {
  const existing = put("existing");
  await rejects(existing, "secret_destination_exists");
  expect((await file(existing, true)).destination).toMatchObject({ effect: "file-replace", previous: { size: 1 } });
  await rejects(put("executable", 1, 0o700), "secret_destination_not_replaceable", true);
  await rejects(put("large", 65537), "secret_destination_not_replaceable", true);
  fs.linkSync(existing, path.join(folder, "hardlink"));
  await rejects(existing, "secret_destination_not_replaceable", true);
  fs.mkdirSync(path.join(folder, "directory"));
  await rejects(path.join(folder, "directory"), "secret_destination_not_replaceable", true);
});

test("compares file ownership with the effective user", async () => {
  const filename = put("foreign");
  const euid = process.geteuid;
  try {
    if (euid?.() === 0) fs.chownSync(filename, 65534, 65534);
    else process.geteuid = () => 0; // An unprivileged test cannot chown a fixture.
    await rejects(filename, "secret_destination_not_replaceable", true);
  } finally { process.geteuid = euid; }
});

test("checks environment names and keys and recognizes the edit effect", async () => {
  for (const name of [".env", ".env.test", "local.env"]) {
    const filename = path.join(folder, name);
    const resolve = () => resolveSecretDestination(project, { kind: "env", path: filename, key: "NAME" });
    expect((await resolve()).destination.effect).toBe("env-add");
    fs.writeFileSync(filename, "export NAME=before\n");
    expect((await resolve()).destination.effect).toBe("env-replace");
  }
  await expect(resolveSecretDestination(project, { kind: "env", path: path.join(folder, ".env."), key: "NAME" }))
    .rejects.toMatchObject({ code: "secret_env_file_name" });
  for (const key of ["1NAME", "name-hyphen", "X".repeat(65), "NAME\n"]) {
    await expect(resolveSecretDestination(project, { kind: "env", path: path.join(folder, ".env"), key }))
      .rejects.toMatchObject({ code: "secret_env_key_invalid" });
  }
});

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd: folder, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error("fixture Git command failed");
}

async function outsideRootsMessage(callerProject: string) {
  try {
    await resolveSecretDestination(callerProject, { kind: "file", path: "relative" });
  } catch (error) {
    if (error instanceof SecretDestinationOutsideRoots) return error.retryMessage();
    throw error;
  }
  throw new Error("expected an outside-roots refusal");
}

function examplePath(message: string): string {
  const match = /Use destination\.path ("(?:[^"\\]|\\.)*")/.exec(message);
  if (!match) throw new Error("expected a quoted retry path");
  return JSON.parse(match[1]);
}

test("the refusal scopes its example to the caller's repository and explains any required ignore rule", async () => {
  git("init");
  resetProjectDirectoryCacheForTests();
  project = projectForCwd(folder)!;
  const message = await outsideRootsMessage(project);
  expect(message).toContain(JSON.stringify(folder));
  expect(message).not.toContain(other);
  const filename = examplePath(message);
  expect(path.dirname(filename)).toBe(folder);
  expect(message).toContain(`Add ${JSON.stringify(path.basename(filename))}`);
  await rejects(filename, "secret_destination_not_ignored");
  fs.writeFileSync(path.join(folder, ".gitignore"), path.basename(filename) + "\n");
  expect((await file(filename)).destination.git).toBe("ignored");
});

test("the refusal prefers a usable second root to changing the first root's Git rules", async () => {
  git("init");
  resetProjectDirectoryCacheForTests();
  project = projectForCwd(folder)!;
  process.env.LLV_SECRET_ROOTS = other;
  const message = await outsideRootsMessage(project);
  for (const allowed of [folder, other]) expect(message).toContain(JSON.stringify(allowed));
  expect(message).not.toContain("Git ignore rules");
  const filename = examplePath(message);
  expect(path.dirname(filename)).toBe(other);
  expect((await file(filename)).destination.git).toBe("outside-repository");
});

test("the refusal excludes roots with unsafe names before listing roots or suggesting setup", async () => {
  const unsafe = path.join(root, "unsafe\u202ename");
  fs.mkdirSync(unsafe);
  process.env.LLV_SECRET_ROOTS = unsafe;
  const mixed = await outsideRootsMessage(project);
  expect(mixed).not.toContain("\u202e");
  expect(mixed).toContain(JSON.stringify(folder));
  expect((await file(examplePath(mixed))).destination.authorizedRoot.path).toBe(folder);

  const onlyUnsafe = await outsideRootsMessage("unregistered-project");
  expect(onlyUnsafe).not.toContain("\u202e");
  expect(onlyUnsafe).toContain("Ask the operator to allow an existing folder");
});

test("a caller without a destination root gets the setup step and no other project's paths", async () => {
  const message = await outsideRootsMessage("unregistered-project");
  expect(message).toContain("Ask the operator to allow an existing folder");
  expect(message).not.toContain(folder);
  expect(message).not.toContain(other);
});

test("allows only ignored untracked files inside a worktree and never runs fsmonitor", async () => {
  git("init");
  const tracked = put("tracked");
  put("Mixed");
  git("add", "--", "tracked", "Mixed");
  fs.writeFileSync(path.join(folder, ".gitignore"), "tracked\nignored\n[[]literal]\nmixed\n");
  const marker = path.join(folder, "monitor-ran");
  const monitor = path.join(folder, "monitor");
  fs.writeFileSync(monitor, "#!/bin/sh\ntouch monitor-ran\n", { mode: 0o700 });
  git("config", "core.fsmonitor", monitor);
  git("config", "core.ignorecase", "true");
  // This catalog path now names a repository project.
  resetProjectDirectoryCacheForTests();
  project = projectForCwd(folder)!;
  await rejects(tracked, "secret_destination_tracked", true);
  await rejects(path.join(folder, "mixed"), "secret_destination_tracked", true);
  await rejects(path.join(folder, "ordinary"), "secret_destination_not_ignored");
  expect((await file(path.join(folder, "ignored"))).destination.git).toBe("ignored");
  expect((await file(path.join(folder, "[literal]"))).destination.git).toBe("ignored");
  expect(fs.existsSync(marker)).toBe(false);
});

test("refuses a path tracked by an enclosing worktree behind a nested repository", async () => {
  git("init");
  const inner = path.join(folder, "inner");
  fs.mkdirSync(inner);
  const entry = path.join(inner, "entry");
  fs.writeFileSync(entry, "tracked outside\n");
  git("add", "--", "inner/entry");
  const result = Bun.spawnSync(["git", "init"], { cwd: inner, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error("nested fixture Git command failed");
  fs.writeFileSync(path.join(inner, ".gitignore"), "entry\n");
  git("ls-files", "--error-unmatch", "--", "inner/entry");
  resetProjectDirectoryCacheForTests();
  project = projectForCwd(folder)!;
  await rejects(entry, "secret_destination_tracked", true);
});

test("on Darwin an enclosing index vetoes a nested dotenv case alias regardless of core.ignorecase", async () => {
  git("init");
  git("config", "core.ignorecase", "false");
  const inner = path.join(folder, "inner");
  fs.mkdirSync(inner);
  fs.writeFileSync(path.join(inner, ".ENV"), "NAME=original\n");
  git("add", "--", "inner/.ENV");
  git("-C", inner, "init");
  git("-C", inner, "config", "core.ignorecase", "true");
  fs.writeFileSync(path.join(inner, ".gitignore"), ".env\n");
  resetProjectDirectoryCacheForTests();
  project = projectForCwd(folder)!;

  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  try {
    await expect(resolveSecretDestination(project, { kind: "env", path: path.join(inner, ".env"), key: "NAME" }))
      .rejects.toMatchObject({ code: "secret_destination_tracked" });
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});
