import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, spyOn, test } from "bun:test";

import {
  isCanonicalProjectId,
  projectIdentityFromDirectory,
  projectIdentityFromRemote,
  projectIdentityFromRepositoryRoot,
  repositoryDisplayName,
  repositoryRootForPath,
} from "./identity";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-project-identity-"));

afterAll(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function createRepository(name: string, remote: string): string {
  const root = path.join(SANDBOX, name);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(root, ".git", "config"), [
    '[remote "origin"]',
    `\turl = ${remote}`,
    "",
  ].join("\n"));
  return root;
}

function createLocalRepository(name: string): string {
  const root = path.join(SANDBOX, name);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(root, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
  return root;
}

test("scp, ssh, and https clones of one remote resolve to one identity", () => {
  const identities = [
    createRepository("clone-scp", "git@example.invalid:team/shared-repository.git"),
    createRepository("clone-ssh", "ssh://git@example.invalid/team/shared-repository.git"),
    createRepository("clone-https", "https://example.invalid/team/shared-repository.git"),
    createRepository("clone-https-bare", "https://example.invalid/team/shared-repository"),
  ].map((root) => projectIdentityFromRepositoryRoot(root)!);

  expect(identities.every(Boolean)).toBe(true);
  expect(new Set(identities.map((identity) => identity.project))).toHaveLength(1);
  expect(new Set(identities.map((identity) => identity.canonicalRemote)))
    .toEqual(new Set(["example.invalid/team/shared-repository"]));
  expect(identities[0]!.displayName).toBe("shared-repository");
});

/* #1321: a packaged release ships no checkout, so the only thing that can name
   the repository it was built from is repository metadata bundled with it. That
   identity has to be the SAME one a live clone of the remote resolves to, or the
   Viewer and its own seat would disagree about which project owns it. */
test("a packaged release with no checkout resolves to the identity of a clone of its remote", () => {
  const clone = createRepository("packaged-clone", "https://example.invalid/team/packaged-repository.git");

  /* `git+` prefixed and `.git` suffixed spellings of one remote, as npm
     repository metadata writes them. */
  for (const remote of [
    "git+https://example.invalid/team/packaged-repository.git",
    "https://example.invalid/team/packaged-repository",
    "git@example.invalid:team/packaged-repository.git",
  ]) {
    expect(projectIdentityFromRemote(remote, SANDBOX)).toEqual(projectIdentityFromRepositoryRoot(clone));
  }

  expect(projectIdentityFromRemote("https://example.invalid/team/other-repository.git", SANDBOX)?.project)
    .not.toBe(projectIdentityFromRepositoryRoot(clone)?.project);
});

test("a remote that names no repository resolves to no identity", () => {
  for (const remote of ["", "   ", "https://example.invalid", "https://example.invalid/"]) {
    expect(projectIdentityFromRemote(remote, SANDBOX)).toBeNull();
  }
});

test("an https remote never parses as an scp host", () => {
  const root = createRepository("https-host", "https://example.invalid/team/host-check.git");
  const identity = projectIdentityFromRepositoryRoot(root)!;
  expect(identity.canonicalRemote.startsWith("example.invalid/")).toBe(true);
  expect(identity.canonicalRemote).not.toContain("https");
});

test("a local repository without origin still has one stable non-unresolved identity", () => {
  const root = createLocalRepository("local-repository");
  const first = projectIdentityFromRepositoryRoot(root);
  const second = projectIdentityFromRepositoryRoot(path.join(root, "."));

  expect(first).toEqual(second);
  expect(first).toMatchObject({
    displayName: "local-repository",
    canonicalRemote: `local:${root}`,
  });
  expect(first?.project).toMatch(/^repo-[a-f0-9]{32}$/);
});

test("a repository's display name is its folder on either path platform", () => {
  expect(repositoryDisplayName("local:C:\\work\\studio\\harbor", path.win32)).toBe("harbor");
  expect(repositoryDisplayName("file:D:\\mirror\\tool", path.win32)).toBe("tool");
  expect(repositoryDisplayName("local:\\\\server\\share\\harbor", path.win32)).toBe("harbor");
  expect(repositoryDisplayName("local:/work/studio/harbor", path.posix)).toBe("harbor");
  expect(repositoryDisplayName("local:/work/studio/harbor\\tools", path.posix)).toBe("harbor\\tools");
  expect(repositoryDisplayName("example.invalid/team/repo", path.win32)).toBe("repo");
  expect(repositoryDisplayName("local:/", path.posix)).toBe("/");
  expect(repositoryDisplayName("local:D:\\", path.win32)).toBe("D:\\");
});

test("a vestigial .git directory without HEAD is not a repository", () => {
  const root = path.join(SANDBOX, "vestigial-home");
  // Tooling plants auxiliary files like info/exclude without ever running
  // `git init` to completion — git itself refuses such a directory.
  fs.mkdirSync(path.join(root, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "**/ignored\n");

  expect(projectIdentityFromRepositoryRoot(root)).toBeNull();
  expect(repositoryRootForPath(path.join(root, "nested", "dir"))).toBeNull();
});

test("a cwd without a repository resolves to a directory-derived project", () => {
  const plain = path.join(SANDBOX, "plain-folder");
  fs.mkdirSync(plain, { recursive: true });
  const identity = projectIdentityFromDirectory(plain)!;
  expect(identity.displayName).toBe("plain-folder");
  expect(identity.project).toMatch(/^dir-[0-9a-f]{32}$/);
  expect(isCanonicalProjectId(identity.project)).toBeTrue();
  // Stable across calls and path spellings.
  expect(projectIdentityFromDirectory(path.join(plain, "."))).toEqual(identity);
  // The home directory reads as home-<name>, never like a repository.
  const home = projectIdentityFromDirectory(os.homedir())!;
  expect(home.displayName).toBe(`home-${path.basename(os.homedir())}`);
});

test("an unchanged git config is read once, and a changed remote is seen on the next lookup", () => {
  const root = createRepository("config-cache", "https://example.invalid/team/first.git");
  const config = path.join(root, ".git", "config");
  const remote = () => projectIdentityFromRepositoryRoot(root)!.canonicalRemote;
  const settled = spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  const reads = spyOn(fs, "readFileSync");
  try {
    for (let lookup = 0; lookup < 50; lookup++) expect(remote()).toBe("example.invalid/team/first");
    expect(reads).toHaveBeenCalledTimes(1);

    // Git writes a lock file and renames it over the config.
    fs.writeFileSync(`${config}.lock`, fs.readFileSync(config, "utf8").replace("first", "other"));
    fs.renameSync(`${config}.lock`, config);
    expect(remote()).toBe("example.invalid/team/other");

    // An editor can rewrite it in place.
    fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace("other", "edited"));
    expect(remote()).toBe("example.invalid/team/edited");

    fs.rmSync(path.join(root, ".git"), { recursive: true });
    expect(projectIdentityFromRepositoryRoot(root)).toBeNull();
  } finally { reads.mockRestore(); settled.mockRestore(); }
});

test("a config touched a moment ago is read again, since a second edit can share its timestamps", () => {
  const root = createRepository("config-fresh", "https://example.invalid/team/fresh.git");
  const changedAt = Number(fs.statSync(path.join(root, ".git", "config")).ctimeMs);
  const now = spyOn(Date, "now").mockReturnValue(changedAt + 1);
  const reads = spyOn(fs, "readFileSync");
  try {
    projectIdentityFromRepositoryRoot(root); projectIdentityFromRepositoryRoot(root);
    expect(reads).toHaveBeenCalledTimes(2);
  } finally { reads.mockRestore(); now.mockRestore(); }
});
