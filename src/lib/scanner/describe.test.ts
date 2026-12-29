import { worktreeMapStore } from "@/lib/projects/persistence";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Database } from "bun:sqlite";
import { afterAll, expect, spyOn, test } from "bun:test";
import { z } from "zod";

import { canonicalProject, persistProjectAliases, resetProjectAliasesForTests } from "@/lib/projects/aliases";
import { directoryProjectId, localRepositoryProjectId, projectIdentityFromRepositoryRoot } from "@/lib/projects/identity";
import { resolveProjectAttribution } from "@/lib/session/projectResolution";
import { resetLegacyDocumentStoresForTests } from "@/lib/state/legacyDocumentStore";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";
import { resetStateReadonlyReaderForTests } from "@/lib/state/sqliteStateStore";

import { globalCache } from "./caches";
import {
  describe,
  parseWorktreeGitdir,
  persistWorktreeMap,
  projectForCwd,
  projectInfoForOpenCodeSession,
  projectInfoFromCwd,
  projectFromSlug,
  projectRootForCwd,
  recordWorktreeResolution,
  recordRecoveredWorktrees,
  searchTextForTranscript,
} from "./describe";

/* The recognisers are written over `path.sep`, so a hard-coded POSIX literal
   here would assert nothing on the `windows-latest` leg of
   `platform-tests.yml`. `abs` builds the same shape for the platform under
   test; `POSIX_ONLY` marks the cases whose behaviour Windows deliberately does
   not have, each of which has a Windows counterpart below stating what it
   becomes instead. */
const DRIVE = process.platform === "win32" ? "C:" : "";
const abs = (...segments: string[]): string => DRIVE + path.sep + segments.join(path.sep);
const POSIX_ONLY = process.platform !== "win32";
const WINDOWS_ONLY = process.platform === "win32";
const CLAUDE_TASK_CONTAINER = `claude-${process.getuid?.() ?? 1000}`;

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-describe-test-"));
const REAL_STATE = process.env.LLV_STATE_DIR;
const REAL_HOME = process.env.HOME;

function createRepository(
  root: string,
  remote = "ssh://git@example.invalid/team/shared-repository.git",
) {
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(root, ".git", "config"), [
    '[remote "origin"]',
    `\turl = ${remote}`,
    "",
  ].join("\n"));
  return projectIdentityFromRepositoryRoot(root)!;
}

function useStateDirectory(name: string): string {
  const state = path.join(SANDBOX, name);
  process.env.LLV_STATE_DIR = state;
  fs.mkdirSync(state, { recursive: true });
  resetProjectAliasesForTests();
  return state;
}

/** Exercise the Windows directory-flush restriction on Linux too. Keep native
    filesystem paths: changing the OS path parser would test a different bug. */
function withWindowsDirectoryFlush<T>(operation: () => T): T {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const fsync = fs.fsyncSync;
  const flush = spyOn(fs, "fsyncSync").mockImplementation(descriptor => {
    if (fs.fstatSync(descriptor).isDirectory()) {
      throw Object.assign(new Error("EPERM: operation not permitted, fsync"), { code: "EPERM" });
    }
    return fsync(descriptor);
  });
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try { return operation(); }
  finally {
    Object.defineProperty(process, "platform", platform);
    flush.mockRestore();
  }
}

test("symlinked and physical sibling worktrees keep one project after deletion", () => {
  useStateDirectory("symlink-worktree-state");
  const disk = path.join(SANDBOX, "grouping-disk");
  const repo = path.join(disk, "repository");
  const identity = createRepository(repo);
  const real = path.join(disk, "repository-pipeline");
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "lane")}\n`);
  const link = path.join(SANDBOX, "Projects");
  fs.symlinkSync(disk, link, "junction");
  const given = path.join(link, "repository-pipeline");
  for (const cwd of [given, real]) {
    expect(projectInfoFromCwd(cwd)).toMatchObject({ project: identity.project, worktree: "lane", repo });
  }
  persistWorktreeMap();
  fs.rmSync(real, { recursive: true });
  globalCache("project-info-cwd-v2").clear();
  globalCache("worktree-git").clear();
  for (const cwd of [given, real]) {
    expect(projectInfoFromCwd(cwd)).toMatchObject({ project: identity.project, worktree: "lane", repo });
  }
});

afterAll(() => {
  resetLegacyDocumentStoresForTests();
  resetStateReadonlyReaderForTests();
  if (REAL_STATE !== undefined) process.env.LLV_STATE_DIR = REAL_STATE;
  else delete process.env.LLV_STATE_DIR;
  if (REAL_HOME !== undefined) process.env.HOME = REAL_HOME;
  else delete process.env.HOME;
  // Linux permits unlinking open SQLite files; Windows requires them closed.
  if (process.platform === "linux" && fs.existsSync("/proc/self/fd")) {
    const held = fs.readdirSync("/proc/self/fd").flatMap(fd => {
      try { return [fs.readlinkSync(`/proc/self/fd/${fd}`)]; } catch { return []; }
    }).filter(filename => filename.startsWith(SANDBOX + path.sep) && filename.includes("state.sqlite"));
    expect(held).toEqual([]);
  }
  // Leaving WAL mode needs an exclusive lock, even where unlinking succeeds.
  for (const file of new Bun.Glob("**/state.sqlite").scanSync({ cwd: SANDBOX })) {
    using db = new Database(path.join(SANDBOX, file), { readwrite: true });
    db.exec("PRAGMA busy_timeout = 0");
    const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = DELETE").get();
    expect(mode?.journal_mode, file).toBe("delete");
  }
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

test("parseWorktreeGitdir resolves an absolute gitdir into repo + worktree name", () => {
  /* Git for Windows writes the pointer with forward slashes and a drive letter
     (`gitdir: C:/repo/.git/worktrees/<name>`); `path.resolve` normalises it
     before the split, which is why the recogniser needs no Windows form. */
  const pointer = WINDOWS_ONLY
    ? "C:/home/user/.agents/tools/live-log-viewer-next/.git/worktrees/live-log-viewer-attention-queue"
    : "/home/user/.agents/tools/live-log-viewer-next/.git/worktrees/live-log-viewer-attention-queue";
  const info = parseWorktreeGitdir(
    abs("home", "user", ".agents", "tools", "live-log-viewer-attention-queue"),
    `gitdir: ${pointer}\n`,
  );
  expect(info).toEqual({
    repo: abs("home", "user", ".agents", "tools", "live-log-viewer-next"),
    worktree: "live-log-viewer-attention-queue",
  });
});

test("parseWorktreeGitdir resolves a relative gitdir against the checkout cwd", () => {
  const info = parseWorktreeGitdir(abs("home", "user", "wt"), "gitdir: ../main/.git/worktrees/wt");
  expect(info).toEqual({ repo: abs("home", "user", "main"), worktree: "wt" });
});

test("parseWorktreeGitdir rejects gitdirs that are not linked worktrees", () => {
  const sub = abs("home", "user", "sub");
  expect(parseWorktreeGitdir(sub, `gitdir: ${abs("home", "user", "main", ".git")}`)).toBeNull();
  expect(parseWorktreeGitdir(sub, "not a git file")).toBeNull();
  /* "worktrees" segment without a .git parent is another repo layout, not a linked checkout */
  expect(parseWorktreeGitdir(sub, `gitdir: ${abs("home", "user", "worktrees", "x")}`)).toBeNull();
});

test("a repository at the filesystem root keeps a usable root path", () => {
  /* The recognisers rebuild the repo by rejoining a `path.sep` split. On POSIX
     the empty prefix is the root; on Windows the same slice leaves a bare `C:`,
     which means "the current directory on C:" and is not `C:\` — the repo would
     then name a different, cwd-dependent place each time it was read. */
  expect(parseWorktreeGitdir(abs("wt"), `gitdir: ${abs(".git", "worktrees", "wt")}`))
    .toEqual({ repo: WINDOWS_ONLY ? "C:\\" : "/", worktree: "wt" });
});

test("an absent cwd cannot inherit the Viewer process project", () => {
  expect(projectForCwd("")).toBeNull();
  expect(projectForCwd("   ")).toBeNull();
});

test("repository identity and display name come from the repository across arbitrary checkout roots", () => {
  const remote = "ssh://git@example.invalid/team/shared-repository.git";
  const roots = [
    path.join(SANDBOX, "home", "primary", "Projects", "shared-repository"),
    path.join(SANDBOX, "home", "primary", "dev", "shared-repository"),
    path.join(SANDBOX, "home", "primary", ".agents", "tools", "shared-repository"),
    path.join(SANDBOX, "srv", "repos", "shared-repository"),
    path.join(SANDBOX, "mnt", "data", "work", "shared-repository"),
    path.join(SANDBOX, "opt", "src", "shared-repository"),
    path.join(SANDBOX, "home", "secondary", "Projects", "shared-repository"),
  ];
  for (const root of roots) {
    createRepository(root, remote);
  }

  const identities = roots.map((root) => projectInfoFromCwd(root));
  expect(identities.every(Boolean)).toBe(true);
  expect(new Set(identities.map((identity) => identity?.project))).toHaveLength(1);
  expect(new Set(identities.map((identity) => identity?.displayName))).toEqual(new Set(["shared-repository"]));
  expect(identities[0]?.project).not.toBe(identities[0]?.displayName);
  expect(identities[0]?.project).not.toContain("Projects");
});

test("repository identity is independent of the resolver HOME", () => {
  const repository = path.join(SANDBOX, "home-independent-repository");
  createRepository(repository);
  const projects: string[] = [];
  try {
    for (const home of [path.join(SANDBOX, "resolver-a"), path.join(SANDBOX, "resolver-b")]) {
      process.env.HOME = home;
      globalCache("project-info-cwd-v2").clear();
      projects.push(projectForCwd(repository)!);
    }
  } finally {
    if (REAL_HOME !== undefined) process.env.HOME = REAL_HOME;
    else delete process.env.HOME;
  }
  expect(new Set(projects)).toHaveLength(1);
});

test("a cwd with no repository projects into its directory-derived project", () => {
  // Even a deleted cwd keeps a stable directory identity — sessions survive
  // their folder being removed, mirroring the worktree-grouping invariant.
  const missing = path.join(SANDBOX, "missing-repository");
  expect(fs.existsSync(missing)).toBe(false);
  const info = projectInfoFromCwd(missing)!;
  expect(info.displayName).toBe("missing-repository");
  expect(info.project).toMatch(/^dir-[0-9a-f]{32}$/);
  expect(info.unresolved).toBeUndefined();
  expect(projectInfoFromCwd(missing)).toEqual(info);
});

test("search text hydration retries after a transient filesystem failure", () => {
  const transcript = path.join(SANDBOX, "transient-search.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: "Recovered search prompt" } }) + "\n");
  const size = fs.statSync(transcript).size;
  const originalOpen = fs.openSync;
  let attempts = 0;
  fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error("too many open files") as NodeJS.ErrnoException;
      error.code = "EMFILE";
      throw error;
    }
    return originalOpen(...args);
  }) as typeof fs.openSync;
  try {
    expect(() => searchTextForTranscript(transcript, size, "claude")).toThrow("too many open files");
    expect(searchTextForTranscript(transcript, size, "claude").firstPrompt).toBe("Recovered search prompt");
  } finally {
    fs.openSync = originalOpen;
  }
});

test.each(["native", "Windows"])("a deleted codex worktree still groups under its parent repo project (%s directory flush)", flushMode => {
  const state = useStateDirectory(`deleted-codex-state-${flushMode}`);
  const liveRepo = path.join(SANDBOX, "deleted-codex-main");
  const identity = createRepository(liveRepo);
  const persist = () => persistProjectAliases([
    { source: "shared-repository", target: identity.project, displayName: identity.displayName },
  ]);
  expect(flushMode === "Windows" ? withWindowsDirectoryFlush(persist) : persist()).toBe(true);
  const dead = path.join(state, ".codex", "worktrees", "2d25", "shared-repository");
  expect(fs.existsSync(dead)).toBe(false);
  expect(projectForCwd(dead)).toBe(identity.project);
  expect(projectForCwd(dead)).toBe(projectForCwd(liveRepo));
});

test("a Claude worktree keeps its parent project after the checkout is removed", () => {
  useStateDirectory("deleted-claude-state");
  const repo = path.join(SANDBOX, "deleted-claude-main");
  const identity = createRepository(repo);
  const worktree = path.join(repo, ".claude", "worktrees", "topic");
  fs.mkdirSync(worktree, { recursive: true });

  const live = projectInfoFromCwd(worktree);
  expect(live).toMatchObject({ project: identity.project, worktree: "topic", repo });

  fs.rmSync(worktree, { recursive: true, force: true });
  globalCache("project-info-cwd-v2").clear();
  globalCache("worktree-git").clear();
  expect(fs.existsSync(worktree)).toBe(false);
  expect(projectInfoFromCwd(worktree)).toEqual(live);
  expect(projectForCwd(worktree)).toBe(projectForCwd(repo));
});

test("a lent checkout groups under its repository while it exists and after its removal", () => {
  useStateDirectory("lent-checkout-state");
  const repo = path.join(SANDBOX, "lent-checkout-main");
  const identity = createRepository(repo);
  const checkout = path.join(repo, ".git", "delegatus-checkouts", "shared-0123456789ab-01234567");
  // Never seen alive by this state directory: the path alone has to name it.
  expect(fs.existsSync(checkout)).toBe(false);
  expect(projectForCwd(checkout)).toBe(identity.project);
  expect(projectInfoFromCwd(path.join(checkout, "src", "lib"))).toMatchObject({ project: identity.project, worktree: "shared-0123456789ab-01234567" });
  globalCache("project-info-cwd-v2").clear();
  fs.mkdirSync(checkout, { recursive: true });
  fs.writeFileSync(path.join(checkout, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "shared-0123456789ab-01234567")}\n`);
  expect(projectForCwd(checkout)).toBe(identity.project);
});

test("a deleted OpenCode worktree still groups under its parent repo", () => {
  useStateDirectory("deleted-opencode-state");
  const repository = path.join(SANDBOX, "kiln-ledger");
  const parent = createRepository(repository);
  const checkout = path.join(SANDBOX, "opencode", "worktree", "cccccc", "kiln-notes");
  const cwd = path.join(checkout, "notes");
  const hint = { checkout, repository };
  const grouped = {
    project: parent.project, repo: fs.realpathSync.native(repository), worktree: "kiln-notes",
  };
  expect(projectInfoForOpenCodeSession(cwd, hint)).toMatchObject(grouped);
  fs.mkdirSync(cwd, { recursive: true });
  expect(projectInfoForOpenCodeSession(cwd, hint)).toBeNull();
  fs.writeFileSync(path.join(checkout, ".git"), `gitdir: ${path.join(repository, ".git", "worktrees", "kiln-notes")}\n`);
  expect(projectInfoForOpenCodeSession(cwd, hint)).toMatchObject(grouped);
  const linkedRepository = path.join(SANDBOX, "linked-kiln-ledger");
  fs.symlinkSync(repository, linkedRepository, "junction");
  expect(projectInfoForOpenCodeSession(cwd, { checkout, repository: linkedRepository })).toMatchObject(grouped);
  fs.rmSync(checkout, { recursive: true });
  expect(projectInfoForOpenCodeSession(cwd, hint)).toMatchObject(grouped);
});

test.each(["native", "Windows"])("a deleted nested checkout inside a Codex worktree groups under the main repo (%s directory flush)", flushMode => {
  const state = useStateDirectory(`deleted-nested-codex-state-${flushMode}`);
  const identity = createRepository(path.join(SANDBOX, "deleted-nested-codex-main"));
  const persist = () => persistProjectAliases([
    { source: "shared-repository", target: identity.project, displayName: identity.displayName },
  ]);
  expect(flushMode === "Windows" ? withWindowsDirectoryFlush(persist) : persist()).toBe(true);
  const dead = path.join(
    state,
    ".codex",
    "worktrees",
    "deleted-catalog-fixture",
    "shared-repository",
    "worktrees",
    "deleted-child",
  );
  expect(fs.existsSync(dead)).toBe(false);
  expect(projectForCwd(dead)).toBe(identity.project);
});

test.if(POSIX_ONLY)("a deleted worktree scratchpad cwd groups under the encoded parent repo", () => {
  const repo = path.join(SANDBOX, "scratchpad-worktree-repository");
  createRepository(repo);
  const worktree = path.join(repo, ".worktrees", "runtime-host-spike");
  const slug = worktree.replace(/[^a-zA-Z0-9]/g, "-");
  const dead = path.join(os.tmpdir(), CLAUDE_TASK_CONTAINER, slug, "deleted-session", "scratchpad", "probes");
  expect(fs.existsSync(dead)).toBe(false);
  expect(projectForCwd(dead)).toBe(projectForCwd(repo));
  expect(projectRootForCwd(dead)).toBe(repo);
});

test.if(POSIX_ONLY)("a main-checkout scratchpad cwd groups under its encoded project", () => {
  const repo = path.join(SANDBOX, "scratchpad-main-repository");
  createRepository(repo);
  const slug = repo.replace(/[^a-zA-Z0-9]/g, "-");
  const dead = path.join(os.tmpdir(), CLAUDE_TASK_CONTAINER, slug, "deleted-session", "scratchpad", "probes");
  expect(fs.existsSync(dead)).toBe(false);
  expect(projectForCwd(dead)).toBe(projectForCwd(repo));
});

test.if(POSIX_ONLY)("a deleted scratchpad encoded from an external repository keeps its canonical root", () => {
  const repo = path.join(SANDBOX, "external-root", "repo.with-hyphen");
  createRepository(repo);
  const slug = repo.replace(/[^a-zA-Z0-9]/g, "-");
  const dead = path.join(os.tmpdir(), CLAUDE_TASK_CONTAINER, slug, "deleted-session", "scratchpad", "probes");

  expect(fs.existsSync(dead)).toBe(false);
  expect(projectForCwd(dead)).toBe(projectForCwd(repo));
  expect(projectRootForCwd(dead)).toBe(repo);

  const missingSlug = path.join(SANDBOX, "removed-external-repo").replace(/[^a-zA-Z0-9]/g, "-");
  const missing = path.join(os.tmpdir(), CLAUDE_TASK_CONTAINER, missingSlug, "deleted-session", "scratchpad");
  expect(projectRootForCwd(missing)).toBeUndefined();
});

test("the outer nested worktree wins over a later specialized container", () => {
  const repo = path.join(SANDBOX, "outer-repo");
  createRepository(repo);
  const dead = path.join(repo, "worktrees", "outer", ".codex", "worktrees", "inner-hash", "InnerRepo");
  expect(fs.existsSync(dead)).toBe(false);
  expect(projectForCwd(dead)).toBe(projectForCwd(repo));
});

test.if(POSIX_ONLY)("a scratchpad encoded from nested worktrees keeps the outer project", () => {
  const repo = path.join(SANDBOX, "nested-scratchpad-repository");
  createRepository(repo);
  const nested = path.join(repo, ".worktrees", "outer", ".claude", "worktrees", "inner");
  const slug = nested.replace(/[^a-zA-Z0-9]/g, "-");
  const dead = path.join(os.tmpdir(), CLAUDE_TASK_CONTAINER, slug, "deleted-session", "scratchpad");
  expect(fs.existsSync(dead)).toBe(false);
  expect(projectForCwd(dead)).toBe(projectForCwd(repo));
  const root = path.join(SANDBOX, "nested-scratchpad-transcripts");
  const transcript = path.join(root, "nested-scratchpad", "session.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", cwd: dead, message: { content: "Nested scratchpad" } }) + "\n");
  expect(describe("claude-projects", root, transcript, fs.statSync(transcript))).toMatchObject({
    project: projectForCwd(repo),
    worktree: "outer",
  });
});

test.if(POSIX_ONLY)("a scratchpad encoded from a deleted Codex worktree keeps the repo project", () => {
  const state = useStateDirectory("deleted-codex-scratchpad-state");
  const identity = createRepository(path.join(SANDBOX, "deleted-codex-scratchpad-main"));
  expect(persistProjectAliases([
    { source: "shared-repository", target: identity.project, displayName: identity.displayName },
  ])).toBe(true);
  const codexWorktree = path.join(
    state,
    ".codex",
    "worktrees",
    "2d25",
    "shared-repository",
    "worktrees",
    "inner",
  );
  const slug = codexWorktree.replace(/[^a-zA-Z0-9]/g, "-");
  const dead = path.join(os.tmpdir(), CLAUDE_TASK_CONTAINER, slug, "deleted-session", "scratchpad");
  expect(fs.existsSync(dead)).toBe(false);
  expect(projectForCwd(dead)).toBe(identity.project);
});

/* The Windows counterparts of the five scratchpad cases above. Recogniser #1
   (`projectInfoFromClaudeTaskCwd`) and the slug walk it leans on
   (`repoPathFromSlug`) are the two pieces of the grouping algorithm that
   Windows does not get in phase 1, and AGENTS.md is explicit that a recogniser
   must not be allowed to stop matching quietly. These say out loud what they
   become: the container is still recognised and the key is still stable, but it
   is the slug's key rather than the repository's, because the frontier walk
   that recovers a repository path from a slug starts at the POSIX root and a
   Windows slug starts at a drive letter. Nothing in the design claims to know
   what Claude Code names that container on Windows — the layout has never been
   observed — so the case that would settle it is listed as deferred, not
   asserted here. */
test.if(WINDOWS_ONLY)("a Windows scratchpad slug lands in Unresolved rather than under its repository", () => {
  /* Measured on the Windows leg, and worse than "it groups by its slug": with
     no repository path recovered there is no canonical project id either, and
     `aliasedProjectInfo` answers Unresolved for a bare slug. Every scratchpad
     session on Windows therefore pools together instead of grouping per
     repository. That is the honest degrade until the slug walk learns drive
     roots; the README says so. */
  const repo = path.join(SANDBOX, "windows-scratchpad-repository");
  createRepository(repo);
  const slug = repo.replace(/[^a-zA-Z0-9]/g, "-");
  // A Windows slug opens with a drive letter, and the slug walk starts at the
  // POSIX root, which is precisely why it recovers nothing.
  expect(slug.startsWith("-")).toBe(false);
  expect(slug).toMatch(/^[A-Za-z]--/);
  const dead = path.join(os.tmpdir(), CLAUDE_TASK_CONTAINER, slug, "deleted-session", "scratchpad", "probes");

  expect(fs.existsSync(dead)).toBe(false);
  expect(projectInfoFromCwd(dead)).toMatchObject({ unresolved: true });
  expect(projectRootForCwd(dead)).toBeUndefined();
  expect(projectForCwd(dead)).not.toBe(projectForCwd(repo));
  // Still stable across reads, which is the part that must not regress.
  expect(projectForCwd(dead)).toBe(projectForCwd(dead));
});

test.if(WINDOWS_ONLY)("a Windows worktree slug still names its worktree", () => {
  /* `worktreeFromSlug` is pure string work over the encoded `--worktrees-`
     marker, so it keeps working; only the repository-path recovery beneath it
     goes away. */
  const repo = path.join(SANDBOX, "windows-scratchpad-worktree-repo");
  createRepository(repo);
  const worktree = path.join(repo, ".worktrees", "runtime-host-spike");
  const slug = worktree.replace(/[^a-zA-Z0-9]/g, "-");
  const dead = path.join(os.tmpdir(), CLAUDE_TASK_CONTAINER, slug, "deleted-session", "scratchpad", "probes");

  expect(projectInfoFromCwd(dead)?.worktree).toBe("runtime-host-spike");
  expect(projectRootForCwd(dead)).toBeUndefined();
});

test("a deleted nested worktree (repo/worktrees/<name>) still groups under its parent repo", () => {
  /* `git worktree add worktrees/foo` and the dotted `.worktrees/foo` nest the
     checkout inside the repo, so the repo is the path prefix — recognizable by
     path even after the checkout is deleted, no on-disk `.git` required. */
  const repo = path.join(SANDBOX, "deleted-nested-worktree-main");
  const identity = createRepository(repo);
  const nested = path.join(repo, "worktrees", "memory-ui-redesign");
  const nestedDotted = path.join(repo, ".worktrees", "some-branch");
  // worktree of a worktree
  const deepNested = path.join(repo, "worktrees", "issue-1424", "worktrees", "pr-tools");
  expect(fs.existsSync(nested)).toBe(false);
  expect(projectForCwd(nested)).toBe(projectForCwd(repo));
  expect(projectForCwd(nestedDotted)).toBe(projectForCwd(repo));
  expect(projectForCwd(deepNested)).toBe(projectForCwd(repo));
  expect(projectForCwd(nested)).toBe(identity.project);
  expect(projectInfoFromCwd(nested)?.worktree).toBe("memory-ui-redesign");
});

test("a Copilot session from a deleted worktree still groups under its parent repo", () => {
  /* docs/design/copilot-engine.md 3.1: a Copilot transcript's cwd is
     `session.start.data.context.cwd`, and it goes through the same one
     algorithm as every other engine. The worktree is gone before the scan. */
  useStateDirectory("deleted-copilot-state");
  const repo = path.join(SANDBOX, "deleted-copilot-main");
  const identity = createRepository(repo);
  const deadWorktree = path.join(repo, ".worktrees", "copilot-lane");
  expect(fs.existsSync(deadWorktree)).toBe(false);
  const root = path.join(SANDBOX, "copilot-home", "session-state");
  const sessionId = crypto.randomUUID();
  const transcript = path.join(root, sessionId, "events.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, [
    { type: "session.start", data: { sessionId, copilotVersion: "1.0.87", context: { cwd: deadWorktree } }, timestamp: "2026-09-22T20:00:00.000Z" },
    { type: "user.message", data: { content: "Fix the flaky test" }, timestamp: "2026-09-22T20:00:01.000Z" },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");

  const described = describe("copilot-sessions", root, transcript, fs.statSync(transcript));
  expect(described).toMatchObject({
    engine: "copilot",
    fmt: "copilot",
    kind: "session",
    cwd: deadWorktree,
    project: identity.project,
    worktree: "copilot-lane",
    title: "Fix the flaky test",
  });
  expect(projectForCwd(repo)).toBe(described.project);
});

test("an Antigravity session from a deleted worktree still groups under its parent repo", () => {
  /* docs/design/antigravity-engine.md 3.5: an Antigravity transcript's cwd is
     `session.start.data.cwd`, routed through `projectInfoFromCwd` so live and
     deleted checkouts resolve to the exact same parent repository project. */
  useStateDirectory("deleted-antigravity-state");
  const repo = path.join(SANDBOX, "deleted-antigravity-main");
  const identity = createRepository(repo);
  const deadWorktree = path.join(repo, ".worktrees", "antigravity-lane");
  expect(fs.existsSync(deadWorktree)).toBe(false);
  const root = path.join(SANDBOX, "antigravity-home", "sessions");
  const sessionId = crypto.randomUUID();
  const transcript = path.join(root, sessionId, "events.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, [
    {
      type: "session.start",
      data: {
        sessionId,
        cwd: deadWorktree,
        model: "gemini-4-neon",
        baseModel: "gemini-4-neon",
        effort: "xhigh",
        agyVersion: "1.5.13",
      },
      timestamp: "2026-11-23T20:00:00.000Z",
    },
    { type: "user.message", data: { content: "Investigate worktree grouping" }, timestamp: "2026-11-23T20:00:01.000Z" },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");

  const described = describe("antigravity-sessions", root, transcript, fs.statSync(transcript));
  expect(described).toMatchObject({
    engine: "antigravity",
    fmt: "antigravity",
    kind: "session",
    cwd: deadWorktree,
    project: identity.project,
    worktree: "antigravity-lane",
    title: "Investigate worktree grouping",
  });
  expect(projectForCwd(repo)).toBe(described.project);
});

test("conversation metadata carries the exact cwd and its canonical project root", () => {
  const repo = path.join(SANDBOX, "cwd-project");
  const cwd = path.join(repo, ".worktrees", "issue-173");
  const root = path.join(SANDBOX, "cwd-transcripts");
  const transcript = path.join(root, "cwd-project", "session.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", cwd, message: { content: "Prefill cwd" } }) + "\n");

  expect(describe("claude-projects", root, transcript, fs.statSync(transcript))).toMatchObject({
    cwd,
    projectRoot: repo,
  });
});

test("conversation metadata marks an unresolved deleted scratchpad root explicitly", () => {
  const missingSlug = path.join(SANDBOX, "removed-external-repo").replace(/[^a-zA-Z0-9]/g, "-");
  const cwd = path.join(os.tmpdir(), CLAUDE_TASK_CONTAINER, missingSlug, "deleted-session", "scratchpad");
  const root = path.join(SANDBOX, "unresolved-scratchpad-transcripts");
  const transcript = path.join(root, "removed-external-repo", "session.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", cwd, message: { content: "Prefill cwd" } }) + "\n");

  expect(fs.existsSync(cwd)).toBe(false);
  expect(describe("claude-projects", root, transcript, fs.statSync(transcript))).toMatchObject({ cwd, projectRoot: null });
});

test("growing Codex transcripts retain cwd metadata after the project cache warms", () => {
  const repo = path.join(SANDBOX, "codex-cwd-project");
  const cwd = path.join(repo, ".worktrees", "issue-174");
  const root = path.join(SANDBOX, "codex-cwd-transcripts");
  const transcript = path.join(root, "2026", "07", "rollout-cwd.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd } }) + "\n");

  expect(describe("codex-sessions", root, transcript, fs.statSync(transcript))).toMatchObject({ cwd, projectRoot: repo });
  fs.appendFileSync(transcript, JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "continue" } }) + "\n");
  expect(describe("codex-sessions", root, transcript, fs.statSync(transcript))).toMatchObject({ cwd, projectRoot: repo });
});

/* Project names as a Codex transcript yields them (#37). Names used to be the
   folder's path with every character outside ASCII letters and digits turned
   into a hyphen, which erased Unicode and merged folders. */
function describeCodexSession(name: string, cwd: string) {
  const root = path.join(SANDBOX, "project-name-transcripts");
  const transcript = path.join(root, "2026", "07", `rollout-${name}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd } }) + "\n");
  return describe("codex-sessions", root, transcript, fs.statSync(transcript));
}
const hyphenized = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

test("a Codex session in a Unicode folder without Git is named as the folder is, live and deleted (#37)", () => {
  useStateDirectory("unicode-folder-state");
  const cwd = path.join(SANDBOX, "home", "Documents", "Мої нотатки");
  fs.mkdirSync(cwd, { recursive: true });
  const live = describeCodexSession("unicode-live", cwd);
  expect(live).toMatchObject({ projectName: "Мої нотатки", cwd, projectRoot: null });
  expect(live.project).toBe(directoryProjectId(fs.realpathSync.native(cwd)));
  expect(live.projectUnresolved).toBeUndefined();
  expect(live.worktree).toBeUndefined();

  fs.rmSync(cwd, { recursive: true });
  globalCache("project-info-cwd-v2").clear();
  expect(describeCodexSession("unicode-deleted", cwd)).toMatchObject({ project: live.project, projectName: "Мої нотатки", cwd });
});

test("Codex sessions in sibling worktrees share the repository's project and name their worktree, live and deleted (#37)", () => {
  useStateDirectory("codex-sibling-worktrees-state");
  const repo = path.join(SANDBOX, "home", "work", "studio", "harbor");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  /* No origin: the repository is known by its local path alone. */
  fs.writeFileSync(path.join(repo, ".git", "config"), "[core]\n\tbare = false\n");
  const siblings = ["harbor-search", "harbor-export"];
  for (const name of siblings) {
    const admin = path.join(repo, ".git", "worktrees", name);
    const checkout = path.join(path.dirname(repo), name);
    fs.mkdirSync(admin, { recursive: true });
    fs.mkdirSync(checkout);
    fs.writeFileSync(path.join(admin, "HEAD"), `ref: refs/heads/${name}\n`);
    fs.writeFileSync(path.join(admin, "commondir"), "../..\n");
    fs.writeFileSync(path.join(checkout, ".git"), `gitdir: ${admin}\n`);
  }
  const parent = describeCodexSession("harbor", repo);
  expect(parent).toMatchObject({ projectName: "harbor", projectRoot: repo });
  const expected = (name: string) => ({ project: parent.project, projectName: "harbor", projectRoot: repo, worktree: name, cwd: path.join(path.dirname(repo), name) });
  for (const name of siblings) expect(describeCodexSession(name, expected(name).cwd)).toMatchObject(expected(name));

  for (const name of siblings) {
    fs.rmSync(path.join(repo, ".git", "worktrees", name), { recursive: true });
    fs.rmSync(expected(name).cwd, { recursive: true });
  }
  globalCache("project-info-cwd-v2").clear();
  globalCache("worktree-git").clear();
  for (const name of siblings) expect(describeCodexSession(`${name}-deleted`, expected(name).cwd)).toMatchObject(expected(name));
});

test("distinct Codex folders stay distinct projects, where their names match and where their hyphenized paths do (#37)", () => {
  useStateDirectory("distinct-folders-state");
  const documents = path.join(SANDBOX, "home", "Documents");
  const sameName = ["2026-07-09", "2026-07-10"].map((day) => path.join(documents, "Codex", day, "new-chat"));
  const sameSlug = ["Рецепти", "Подорож"].map((name) => path.join(documents, name));
  expect(hyphenized(sameSlug[0]!)).toBe(hyphenized(sameSlug[1]!));
  const folders = [...sameName, ...sameSlug];
  for (const cwd of folders) fs.mkdirSync(cwd, { recursive: true });
  const described = folders.map((cwd, index) => describeCodexSession(`distinct-${index}`, cwd));
  expect(described.map((entry) => entry.projectName)).toEqual(["new-chat", "new-chat", "Рецепти", "Подорож"]);
  expect(described.map((entry) => entry.cwd)).toEqual(folders);
  expect(new Set(described.map((entry) => entry.project)).size).toBe(folders.length);
});

test("a project-state change recomputes only the overlay, never transcript metadata (#287)", () => {
  const base = path.join(SANDBOX, "identity-split");
  const state = path.join(base, "state");
  fs.mkdirSync(state, { recursive: true });
  process.env.LLV_STATE_DIR = state;
  const repo = path.join(base, "live-log-viewer-next");
  createRepository(repo);
  const worktree = path.join(base, "live-log-viewer-split-branch");
  const root = path.join(base, "codex-root");
  const transcript = path.join(root, "2026", "07", "rollout-split.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd: worktree } }) + "\n");
  const st = fs.statSync(transcript);

  /* The checkout does not exist yet: without repository evidence the cwd is
     held in the visible unresolved group. */
  const before = describe("codex-sessions", root, transcript, st, "state-a");
  expect(before.cwd).toBe(worktree);
  expect(before.worktree).toBeUndefined();

  // The checkout appears (reconciliation would rewrite the project state and
  // change the resolution state key with it).
  fs.mkdirSync(path.join(repo, ".git", "worktrees", "live-log-viewer-split-branch"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "worktrees", "live-log-viewer-split-branch", "HEAD"), "ref: refs/heads/main\n");
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(
    path.join(worktree, ".git"),
    `gitdir: ${path.join(repo, ".git", "worktrees", "live-log-viewer-split-branch")}\n`,
  );

  /* The cwd-resolution and .git-pointer memos hold the unresolved lookup for
     10–60 s in production; expire them so the overlay recompute sees the live
     checkout the way a later scan generation would. */
  globalCache("project-info-cwd-v2").clear();
  globalCache("worktree-git").clear();

  /* The overlay recomputes under the new state key without touching the
     transcript bytes: metadata is keyed by file identity alone. */
  const realOpenSync = fs.openSync;
  const realReadFileSync = fs.readFileSync;
  let transcriptReads = 0;
  const countTranscript = (target: fs.PathOrFileDescriptor | fs.PathLike) => {
    if (String(target) === transcript) transcriptReads += 1;
  };
  fs.openSync = ((target: fs.PathLike, ...rest: [number | string, (fs.Mode | null)?]) => {
    countTranscript(target);
    return realOpenSync(target, ...rest);
  }) as typeof fs.openSync;
  fs.readFileSync = ((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    countTranscript(target);
    return (realReadFileSync as (...args: unknown[]) => ReturnType<typeof fs.readFileSync>)(target, ...rest);
  }) as typeof fs.readFileSync;
  let after;
  try {
    after = describe("codex-sessions", root, transcript, st, "state-b");
  } finally {
    fs.openSync = realOpenSync;
    fs.readFileSync = realReadFileSync;
  }
  expect(transcriptReads).toBe(0);
  expect(after.cwd).toBe(worktree);
  expect(after.title).toBe(before.title);
  expect(projectForCwd(repo)).toBe(after.project);
  expect(after.worktree).toBe("live-log-viewer-split-branch");
});

test.each(["native", "Windows"])("a nested `worktrees` segment under .claude/.codex is left to its own recognizer (%s directory flush)", flushMode => {
  const state = useStateDirectory(`nested-recognizer-state-${flushMode}`);
  const identity = createRepository(path.join(SANDBOX, "nested-recognizer-main"));
  const persist = () => persistProjectAliases([
    { source: "shared-repository", target: identity.project, displayName: identity.displayName },
  ]);
  expect(flushMode === "Windows" ? withWindowsDirectoryFlush(persist) : persist()).toBe(true);
  const codex = path.join(state, ".codex", "worktrees", "2d25", "shared-repository");
  expect(projectForCwd(codex)).toBe(identity.project);
});

test.each(["same-repository", "changed-repository"])("worktree map imports duplicate and empty keys without losing deleted checkout groupings (%s)", mode => {
  const state = useStateDirectory(`dirty-map-${mode}`);
  const repo = path.join(state, "repository");
  const identity = createRepository(repo);
  const otherRepo = path.join(state, "other-repository");
  createRepository(otherRepo, "ssh://git@example.invalid/team/other-repository.git");
  const checkout = path.join(state, "deleted-checkout");
  const before = path.join(state, "deleted-before");
  const after = path.join(state, "deleted-after");
  const first = { repo: mode === "same-repository" ? repo : otherRepo, worktree: "old-lane" };
  const latest = { repo, worktree: "latest-lane" };
  const expected = {
    [before]: { repo, worktree: "before" },
    [checkout]: latest,
    [after]: { repo, worktree: "after" },
  };
  const member = (key: string, value: unknown) => `${JSON.stringify(key)}:${JSON.stringify(value)}`;
  const bytes = `{${[
    member(before, expected[before]), member(checkout, first), member("", first),
    member(after, expected[after]), member(checkout, latest), member(" \t", first),
  ].join(",")}}`;
  const file = path.join(state, "worktree-map.json");
  fs.writeFileSync(file, bytes);
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    // Unpromoted readers and the importer decode the same last recorded value.
    const legacyRead = worktreeMapStore.readExisting(file);
    const outcome = worktreeMapStore.importLegacy(file);
    expect(legacyRead).toEqual(expected);
    expect(outcome.state).toBe("imported");
    expect(outcome.record.gap).toBeNull();
    expect(outcome.record.rowCount).toBe(3);
    expect(warning).toHaveBeenCalledWith("[state import] worktree_map skipped 2 empty keys");
  } finally { warning.mockRestore(); }
  expect(worktreeMapStore.read(file)).toEqual(expected);
  expect(worktreeMapStore.importLegacy(file).state).toBe("already-imported");
  for (const [cwd, mapping] of Object.entries(expected)) {
    expect(fs.existsSync(cwd)).toBe(false);
    expect(projectInfoFromCwd(path.join(cwd, "src"))).toMatchObject({ project: identity.project, ...mapping });
  }
  const kept = fs.readdirSync(state).filter(name => name.startsWith("worktree-map.json.imported-"));
  expect(kept).toHaveLength(1);
  expect(fs.readFileSync(path.join(state, kept[0]!), "utf8")).toBe(bytes);
  worktreeMapStore.checkpointRollbackMirror(file);
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(expected);
  const script = `const { worktreeMapStore } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../projects/persistence.ts"))});`
    + `const { projectInfoFromCwd } = await import(${JSON.stringify(path.resolve(import.meta.dir, "describe.ts"))});`
    + `const file=${JSON.stringify(file)};`
    + `console.log(JSON.stringify({state:worktreeMapStore.importLegacy(file).state,map:worktreeMapStore.read(file),`
    + `groups:${JSON.stringify(Object.keys(expected))}.map(cwd=>projectInfoFromCwd(cwd)?.project)}));`;
  const restarted = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, LLV_STATE_DIR: state }, encoding: "utf8" });
  assertStateChildSuccess(restarted.status, restarted.stderr);
  expect(JSON.parse(restarted.stdout)).toEqual({ state: "already-imported", map: expected, groups: Array(3).fill(identity.project) });
});

test("worktree map writers refuse empty keys before recording a live checkout or recovery", () => {
  const state = useStateDirectory("empty-map-writer");
  const repo = path.join(state, "repository");
  createRepository(repo);
  const checkout = path.join(state, "checkout");
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "lane")}\n`);
  for (const cwd of ["", " \t"]) {
    expect(recordWorktreeResolution(cwd, checkout)).toBeNull();
    expect(() => recordRecoveredWorktrees([{ cwd: checkout, repo, worktree: "lane" }, { cwd, repo, worktree: "invalid" }]))
      .toThrow("Worktree map key is empty");
  }
  const file = path.join(state, "worktree-map.json");
  expect(fs.existsSync(path.join(state, "state.sqlite"))).toBe(false);
  expect(recordWorktreeResolution(checkout)).toEqual({ repo, worktree: "lane" });
  for (const cwd of ["", " \t"]) {
    expect(() => worktreeMapStore.mutate(file, map => ({ next: { ...map, [cwd]: { repo, worktree: "invalid" } }, result: undefined })))
      .toThrow("Worktree map key is empty");
  }
  const expected = { [checkout]: { repo, worktree: "lane" } };
  expect(worktreeMapStore.read(file)).toEqual(expected);
  worktreeMapStore.checkpointRollbackMirror(file);
  expect(worktreeMapStore.legacyCollection(file).parse(JSON.parse(fs.readFileSync(file, "utf8")))).toEqual(expected);
});

test("Windows worktree paths survive SQLite import and a rollback mirror byte for byte", () => {
  const state = useStateDirectory("windows-path-import-state");
  const repo = path.win32.join("R:\\", "repositories", "shared-repository");
  const cwd = path.win32.join("R:\\", "agent-home", ".codex", "worktrees", "lane", "shared-repository");
  const mapping = { [cwd]: { repo, worktree: "lane" } };
  const file = path.join(state, "worktree-map.json");
  const bytes = JSON.stringify(mapping);
  fs.writeFileSync(file, bytes);
  withWindowsDirectoryFlush(() => {
    expect(worktreeMapStore.importLegacy(file).state).toBe("imported");
    expect(worktreeMapStore.read(file)).toEqual(mapping);
    expect(fs.statSync(file).isDirectory()).toBe(true);
    worktreeMapStore.checkpointRollbackMirror(file);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(mapping);
    expect(worktreeMapStore.importLegacy(file).state).toBe("already-imported");
    expect(worktreeMapStore.read(file)).toEqual(mapping);
  });
  const kept = fs.readdirSync(state).filter(name => name.startsWith("worktree-map.json.imported-"));
  expect(kept).toHaveLength(1);
  expect(fs.readFileSync(path.join(state, kept[0]!), "utf8")).toBe(bytes);
  const script = `const { worktreeMapStore } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../projects/persistence.ts"))});`
    + `console.log(JSON.stringify(worktreeMapStore.read(${JSON.stringify(file)})));`;
  const restarted = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, LLV_STATE_DIR: state }, encoding: "utf8" });
  expect(restarted.stderr).toBe("");
  expect(restarted.status).toBe(0);
  expect(JSON.parse(restarted.stdout)).toEqual(mapping);
});

test("a failed Windows rollback file flush still refuses the mirror and can retry", () => {
  const state = useStateDirectory("windows-file-flush-state");
  const file = path.join(state, "worktree-map.json");
  const mapping = { [path.win32.join("R:\\", "checkouts", "lane")]: {
    repo: path.win32.join("R:\\", "repositories", "shared-repository"), worktree: "lane",
  } };
  fs.writeFileSync(file, JSON.stringify(mapping));
  withWindowsDirectoryFlush(() => {
    worktreeMapStore.importLegacy(file);
    const flush = spyOn(fs, "fsyncSync").mockImplementation(() => {
      throw Object.assign(new Error("EIO: file flush failed"), { code: "EIO" });
    });
    try { expect(() => worktreeMapStore.checkpointRollbackMirror(file)).toThrow("EIO"); }
    finally { flush.mockRestore(); }
    expect(worktreeMapStore.read(file)).toEqual(mapping);
    expect(fs.statSync(file).isDirectory()).toBe(true);
    worktreeMapStore.checkpointRollbackMirror(file);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(mapping);
  });
});

test("a wrong-HOME durable mapping is corrected by repository evidence after worktree deletion", () => {
  /* `git worktree add ../live-log-viewer-workflows` has no recognizable path
     layout, so once deleted only a resolution recorded while it was alive ties
     it back to the main repo. Live checkout → `.git` pointer is read AND
     remembered; delete it → the remembered map keeps the same project name. */
  const base = path.join(SANDBOX, "wt-del"); // isolated so cwd keys don't collide with other tests
  const state = path.join(base, "state");
  process.env.LLV_STATE_DIR = state;
  fs.mkdirSync(state, { recursive: true });
  const repo = path.join(base, "live-log-viewer-next");
  const identity = createRepository(repo);
  const worktree = path.join(base, "live-log-viewer-branchx");
  fs.mkdirSync(path.join(repo, ".git", "worktrees", "live-log-viewer-branchx"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "worktrees", "live-log-viewer-branchx", "HEAD"), "ref: refs/heads/main\n");
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(
    path.join(worktree, ".git"),
    `gitdir: ${path.join(repo, ".git", "worktrees", "live-log-viewer-branchx")}\n`,
  );
  fs.writeFileSync(path.join(state, "flows.json"), JSON.stringify({
    flows: [{
      project: "-wrong-home-shared-repository",
      cwd: worktree,
      implementerPath: path.join(base, "missing-transcript.jsonl"),
      rounds: [],
    }],
  }));

  const live = projectForCwd(worktree);
  expect(live).toBe(identity.project);
  persistWorktreeMap();

  fs.rmSync(worktree, { recursive: true, force: true });
  globalCache("worktree-git").clear();
  globalCache("project-info-cwd-v2").clear();
  /* Drop the in-memory map by rebinding to a different state dir, then back —
     the second lookup must reload the resolution from disk, proving it
     survives a process restart, not just an in-memory cache. */
  const other = path.join(base, "wt-map-other");
  fs.mkdirSync(other, { recursive: true });
  process.env.LLV_STATE_DIR = other;
  projectForCwd(worktree);
  process.env.LLV_STATE_DIR = state;
  expect(projectForCwd(worktree)).toBe(live);
});

test("a deleted worktree launch can prove only its missing local parent", () => {
  const state = useStateDirectory("missing-local-parent");
  const repo = path.join(SANDBOX, "orchard");
  const cwd = path.join(SANDBOX, "sibling-checkout");
  fs.writeFileSync(path.join(state, "worktree-map.json"), JSON.stringify({ [cwd]: { repo, worktree: "branch" } }));
  const project = localRepositoryProjectId(repo)!;
  const resolve = (launchProfileProject: string) => resolveProjectAttribution({ cwd, launchProfileProject });
  expect(resolve(project)).toMatchObject({ project, worktree: "branch" });
  expect(resolve(localRepositoryProjectId(cwd)!).project).toBe(directoryProjectId(cwd));
  fs.mkdirSync(repo);
  globalCache("project-info-cwd-v2").clear();
  expect(resolve(project).project).toBe(directoryProjectId(cwd));
});

test("deleted worktrees retain a trusted parent project after the parent checkout is gone", () => {
  const base = path.join(SANDBOX, "absent-aliased-parent");
  const state = path.join(base, "state"); process.env.LLV_STATE_DIR = state; fs.mkdirSync(state, { recursive: true }); resetProjectAliasesForTests();
  const current = createRepository(path.join(base, "current"), "https://example.invalid/fixture/widgets.git");
  const old = path.join(base, "previous"), sibling = path.join(base, "previous-pipeline");
  fs.writeFileSync(path.join(state, "worktree-map.json"), JSON.stringify({ [sibling]: { repo: old, worktree: "lane" } }));
  persistProjectAliases([{ source: directoryProjectId(old), target: current.project, displayName: current.displayName }]);
  for (const cwd of [sibling, path.join(old, "worktrees", "nested"), path.join(old, ".worktrees", "nested", "src")]) {
    expect(fs.existsSync(cwd)).toBe(false);
    expect(projectInfoFromCwd(cwd)).toMatchObject({ project: current.project, repo: old });
  }
});

test("a deleted worktree of a renamed repository still groups under the one project", () => {
  /* Delegatus rename (rename-delegatus.md §2.3): the repository is renamed on
     the forge, the checkout's origin follows, and the forge-proven alias joins
     the old key to the new one. Both worktree layouts that survive deletion
     resolve to the parent checkout by path or by the remembered map, never by
     remote, so they land on the parent's current key and then on the one
     project through the alias. */
  const base = path.join(SANDBOX, "renamed-repository");
  const state = path.join(base, "state");
  process.env.LLV_STATE_DIR = state;
  fs.mkdirSync(state, { recursive: true });
  resetProjectAliasesForTests();
  const repo = path.join(base, "widgets");
  const old = createRepository(repo, "https://github.com/acme/old-widgets.git");
  const nested = path.join(repo, "worktrees", "renamed-lane");
  const sibling = path.join(base, "widgets-pipeline-lane");
  fs.mkdirSync(path.join(repo, ".git", "worktrees", "widgets-pipeline-lane"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "worktrees", "widgets-pipeline-lane", "HEAD"), "ref: refs/heads/main\n");
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "widgets-pipeline-lane")}\n`);
  expect(projectForCwd(nested)).toBe(old.project);
  expect(projectForCwd(sibling)).toBe(old.project);
  persistWorktreeMap();

  /* Both worktrees are deleted, then the repository is renamed. */
  fs.rmSync(sibling, { recursive: true, force: true });
  const renamed = createRepository(repo, "https://github.com/acme/delegated-widgets.git");
  globalCache("worktree-git").clear();
  globalCache("project-info-cwd-v2").clear();
  expect(renamed.project).not.toBe(old.project);
  expect(persistProjectAliases([
    { source: old.project, target: renamed.project, displayName: renamed.displayName },
  ])).toBe(true);

  expect(fs.existsSync(nested)).toBe(false);
  expect(fs.existsSync(sibling)).toBe(false);
  for (const cwd of [repo, nested, sibling]) {
    expect(canonicalProject(projectForCwd(cwd)!)).toBe(renamed.project);
  }
  expect(canonicalProject(old.project)).toBe(renamed.project);
});

test("a deleted worktree still groups under its parent repo: a pipeline sibling the worktree sweep removed", () => {
  /* The worktree sweep (#2202) records the checkout's resolution and then runs
     `git worktree remove`, which deletes the directory and git's own record of
     it. Nothing about `widgets-pipeline-<id>` names the repository, so the
     recorded map is all that is left; a session that ran in a subdirectory
     resolves through the checkout's record. */
  const base = path.join(SANDBOX, "swept-pipeline-sibling");
  const state = path.join(base, "state");
  process.env.LLV_STATE_DIR = state;
  fs.mkdirSync(state, { recursive: true });
  resetProjectAliasesForTests();
  const repo = path.join(base, "widgets");
  const sibling = path.join(base, "widgets-pipeline-5ca1ab1e");
  const run = (args: string[], cwd: string) => {
    const result = spawnSync("git", ["-c", "user.name=Sweep Test", "-c", "user.email=sweep@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    expect(result.status).toBe(0);
  };
  fs.mkdirSync(repo, { recursive: true });
  run(["init", "-q", "-b", "main"], repo);
  run(["remote", "add", "origin", "https://github.com/acme/widgets.git"], repo);
  run(["commit", "-q", "--allow-empty", "-m", "initial"], repo);
  run(["worktree", "add", "-q", "-b", "pipeline/5ca1ab1e", sibling, "main"], repo);
  const parent = projectForCwd(repo);
  expect(parent).toBeTruthy();

  expect(recordWorktreeResolution(sibling)).toEqual({ repo: fs.realpathSync(repo), worktree: "widgets-pipeline-5ca1ab1e" });
  run(["worktree", "remove", sibling], repo);
  expect(fs.existsSync(sibling)).toBe(false);

  /* Rebind to another state directory and back, so the map is read from disk. */
  globalCache("worktree-git").clear();
  globalCache("project-info-cwd-v2").clear();
  const other = path.join(base, "other-state");
  fs.mkdirSync(other, { recursive: true });
  process.env.LLV_STATE_DIR = other;
  projectForCwd(sibling);
  process.env.LLV_STATE_DIR = state;
  globalCache("project-info-cwd-v2").clear();
  expect(projectForCwd(sibling)).toBe(parent);
  expect(projectForCwd(path.join(sibling, "src", "lib"))).toBe(parent);
});

/** Timing alone proves no write: require the child exit here and the map below. */
function assertWorktreeChildSuccess(child: Pick<SpawnSyncReturns<string>, "pid" | "status" | "stderr">): void {
  const transactionTiming = z.strictObject({
    collection: z.literal("worktree_map"), heldMs: z.number().int().min(50),
    pid: z.number().int().positive().pipe(z.literal(child.pid)), role: z.literal("unowned"),
  });
  // The shared validator checks the complete wire shape. Bind its successful
  // state records to this synchronous worktree writer before handing them off.
  const worktreeWait = z.object({
    site: z.literal("state-write-lock"), subject: z.literal("worktree_map"),
    role: z.literal("unowned"), synchronous: z.literal(true), operationId: z.null(),
    label: z.string(),
    stateWait: z.object({
      pid: z.number().int().positive().pipe(z.literal(child.pid)),
      callSite: z.enum(["state.lease", "state.lease.release", "state.marker", "state.transaction.worktree_map"]),
      outcome: z.literal("success"), processKind: z.literal("embedded"),
    }),
  }).refine(sample => sample.label === sample.stateWait.callSite);
  try {
    const waits: string[] = [];
    const lines = child.stderr === "" ? [] : child.stderr.replace(/\r?\n$/, "").split(/\r?\n/);
    for (const line of lines) {
      const holdPrefix = "[state transaction-hold] ";
      const waitPrefix = "[blocking-wait] ";
      if (line.startsWith(holdPrefix)) {
        transactionTiming.parse(JSON.parse(line.slice(holdPrefix.length)));
      } else if (line.startsWith(waitPrefix)) {
        worktreeWait.parse(JSON.parse(line.slice(waitPrefix.length)));
        waits.push(line);
      } else {
        throw new Error("unexpected worktree child diagnostic");
      }
    }
    assertStateChildSuccess(child.status, waits.join("\n"));
  } catch (cause) {
    throw new Error(`worktree child failed (status=${child.status}, pid=${child.pid}); stderr:\n${child.stderr}`, { cause });
  }
}

test.each(["LF", "CRLF"])("worktree child result accepts only bound SQLite timing (%s)", ending => {
  const newline = ending === "LF" ? "\n" : "\r\n";
  const script = `
    const wait = { site: "state-write-lock", role: "unowned", durationMs: 91.6,
      synchronous: true, subject: "worktree_map", label: "state.lease", operationId: null,
      at: "2026-01-01T00:00:00.000Z",
      stateWait: { callSite: "state.lease", reason: "sqlite", outcome: "success", attempts: 1,
        maxSliceMs: 91.6, backoffMs: 0, synchronousSleepMs: 0, release: null,
        pid: process.pid, processKind: "embedded" } };
    const hold = { collection: "worktree_map", heldMs: 74, pid: process.pid, role: "unowned" };
    process.stderr.write("[blocking-wait] " + JSON.stringify(wait) + ${JSON.stringify(newline)}
      + "[state transaction-hold] " + JSON.stringify(hold) + ${JSON.stringify(newline)});
    process.stdout.write(String(process.pid));
  `;
  const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
  expect(child.status).toBe(0);
  expect(child.pid).toBeGreaterThan(0);
  expect(child.stdout).toBe(String(child.pid));
  const [waitLine, holdLine, tail] = child.stderr.split(newline);
  expect(tail).toBe("");
  const wait = JSON.parse(waitLine!.slice("[blocking-wait] ".length));
  const hold = JSON.parse(holdLine!.slice("[state transaction-hold] ".length));
  const line = (prefix: string, value: unknown) => prefix + JSON.stringify(value) + newline;
  const waitRecord = (value: unknown) => line("[blocking-wait] ", value);
  const holdRecord = (value: unknown) => line("[state transaction-hold] ", value);
  for (const stderr of ["", waitLine + newline, holdLine + newline, child.stderr]) {
    assertWorktreeChildSuccess({ ...child, stderr });
    for (const status of [3, null]) {
      expect(() => assertWorktreeChildSuccess({ ...child, status, stderr })).toThrow();
    }
  }
  for (const callSite of ["state.lease.release", "state.marker", "state.transaction.worktree_map"]) {
    assertWorktreeChildSuccess({ ...child, stderr: waitRecord({ ...wait, label: callSite,
      stateWait: { ...wait.stateWait, callSite } }) });
  }
  const failed = spawnSync(process.execPath, ["-e", script + "process.exit(3);"], { encoding: "utf8" });
  expect(failed.status).toBe(3);
  expect(() => assertWorktreeChildSuccess(failed)).toThrow(failed.stderr);
  const unexpected = [
    "unknown warning" + newline, "[blocking-wait] {" + newline, "[state transaction-hold] {" + newline,
    waitRecord(null), holdRecord(null), waitRecord({}), holdRecord({}),
    ...["error", "extra"].flatMap(key => [
      waitRecord({ ...wait, [key]: "unexpected" }),
      waitRecord({ ...wait, stateWait: { ...wait.stateWait, [key]: "unexpected" } }),
      holdRecord({ ...hold, [key]: "unexpected" }),
    ]),
    ...["refused", "deferred"].map(key => waitRecord({ ...wait, [key]: true })),
    ...["error", "refused", "deferred", "waiting", "timeout"].map(outcome =>
      waitRecord({ ...wait, stateWait: { ...wait.stateWait, outcome } })),
    waitRecord({ ...wait, subject: "other" }), holdRecord({ ...hold, collection: "other" }),
    ...[0, child.pid + 1].flatMap(pid => [
      waitRecord({ ...wait, stateWait: { ...wait.stateWait, pid } }), holdRecord({ ...hold, pid }),
    ]),
    waitRecord({ ...wait, label: "other" }), waitRecord({ ...wait, operationId: "other" }),
    waitRecord({ ...wait, stateWait: { ...wait.stateWait, callSite: "state.other" }, label: "state.other" }),
    waitRecord({ ...wait, site: "registry-lock" }), waitRecord({ ...wait, synchronous: false }),
    waitRecord({ ...wait, stateWait: { ...wait.stateWait, processKind: "viewer" } }),
    ...["viewer", ""].flatMap(role => [waitRecord({ ...wait, role }), holdRecord({ ...hold, role })]),
    ...[49, 50.5, "74"].map(heldMs => holdRecord({ ...hold, heldMs })),
    waitRecord({ ...wait, durationMs: 49 }), waitRecord({ ...wait, at: "invalid" }),
    newline, " " + newline, child.stderr + newline, child.stderr + "error" + newline,
    waitLine + " trailing error" + newline, holdLine + " trailing error" + newline,
    "[mcp slow] pid=7 role=unowned tool=list_tasks callerMs=0 httpMs=0 claimMs=0 bindingMs=2000 completionMs=0 serializationMs=0 serviceTotalMs=2000 replayMs=0" + newline,
  ];
  for (const stderr of unexpected) {
    // Retain the entire raw stream, including valid neighbours, in the failure.
    expect(() => assertWorktreeChildSuccess({ ...child, stderr })).toThrow(stderr);
    expect(() => assertWorktreeChildSuccess({ ...child, stderr: child.stderr + stderr })).toThrow(child.stderr + stderr);
  }
});

test("two processes writing the worktree map keep each other's records (#2202)", () => {
  /* The order the review reproduced: process A reads the map, process B
     records a checkout the sweep is about to remove, A records another one.
     A write used to replace the file with A's memory and drop B's record,
     which after the removal can never be learned again. */
  const base = path.join(SANDBOX, "two-writers");
  const state = path.join(base, "state");
  process.env.LLV_STATE_DIR = state;
  fs.mkdirSync(state, { recursive: true });
  resetProjectAliasesForTests();
  const repo = path.join(base, "widgets");
  const run = (args: string[], cwd: string) => {
    const result = spawnSync("git", ["-c", "user.name=Sweep Test", "-c", "user.email=sweep@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    expect(result.status).toBe(0);
  };
  fs.mkdirSync(repo, { recursive: true });
  run(["init", "-q", "-b", "main"], repo);
  run(["remote", "add", "origin", "https://github.com/acme/widgets.git"], repo);
  run(["commit", "-q", "--allow-empty", "-m", "initial"], repo);
  const [a, b, c] = ["wt-a", "wt-b", "wt-c"].map((name) => {
    const worktree = path.join(base, name);
    run(["worktree", "add", "-q", "-b", name, worktree, "main"], repo);
    return worktree;
  });
  const parent = projectForCwd(repo);
  globalCache("worktree-git").clear();
  globalCache("project-info-cwd-v2").clear();

  /* A: resolves a live checkout, which loads the map, and flushes it. */
  expect(projectForCwd(c)).toBe(parent);
  persistWorktreeMap();

  /* B: a second process on the same state records wt-b. */
  const child: NodeJS.ProcessEnv = { ...process.env, LLV_STATE_DIR: state };
  delete child.LLV_STRUCTURED_HOST;
  const script = `const { recordWorktreeResolution } = await import(${JSON.stringify(path.join(import.meta.dir, "describe.ts"))});`
    + `if (!recordWorktreeResolution(${JSON.stringify(b)})) process.exit(3);`;
  const second = spawnSync(process.execPath, ["-e", script], { cwd: path.join(import.meta.dir, "..", "..", ".."), env: child, encoding: "utf8" });
  assertWorktreeChildSuccess(second);
  expect(second.status).toBe(0);

  /* A: records wt-a without having re-read the file. */
  expect(recordWorktreeResolution(a)).not.toBeNull();
  const onDisk = worktreeMapStore.read(path.join(state, "worktree-map.json")) as Record<string, unknown>;
  expect(Object.keys(onDisk).sort()).toEqual([a, b, c].sort());

  /* B's checkout is removed; A still resolves it through the file B wrote. */
  run(["worktree", "remove", b], repo);
  globalCache("worktree-git").clear();
  globalCache("project-info-cwd-v2").clear();
  expect(projectForCwd(b)).toBe(parent);
});

test("a pre-change slug follows its repository alias", () => {
  useStateDirectory("slug-alias-state");
  const identity = createRepository(path.join(SANDBOX, "slug-alias-main"));
  const legacy = "-legacy-root-shared-repository";
  expect(persistProjectAliases([
    { source: legacy, target: identity.project, displayName: identity.displayName },
  ])).toBe(true);
  expect(projectFromSlug(legacy)).toBe(identity.project);
});

test("stale flow cwd keeps a removed sibling worktree under its saved project", () => {
  const state = useStateDirectory("stale-flow-state");
  const cwd = path.join(SANDBOX, "live-log-viewer-workflows");
  const identity = createRepository(path.join(SANDBOX, "stale-flow-main"));
  const project = "-legacy-root-shared-repository";
  expect(persistProjectAliases([
    { source: project, target: identity.project, displayName: identity.displayName },
  ])).toBe(true);
  const root = path.join(SANDBOX, "claude-projects");
  const slug = "-home-latand--agents-tools-live-log-viewer-workflows";
  const transcript = path.join(root, slug, "session.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(
    path.join(state, "flows.json"),
    JSON.stringify({
      flows: [
        {
          project,
          cwd,
          implementerPath: transcript,
          rounds: [],
        },
      ],
    }),
  );
  fs.writeFileSync(
    transcript,
    JSON.stringify({ type: "user", cwd, message: { content: "Investigate grouping" } }) + "\n",
  );

  const meta = describe("claude-projects", root, transcript, fs.statSync(transcript));
  expect(meta.project).toBe(identity.project);
  expect(meta.worktree).toBe("live-log-viewer-workflows");
});

test("stale flow slug keeps orphan background tasks under the saved project", () => {
  const state = useStateDirectory("task-state");
  const cwd = path.join(SANDBOX, "live-log-viewer-workflows");
  const identity = createRepository(path.join(SANDBOX, "stale-task-main"));
  const project = "-legacy-root-shared-repository";
  expect(persistProjectAliases([
    { source: project, target: identity.project, displayName: identity.displayName },
  ])).toBe(true);
  const slug = "-home-latand--agents-tools-live-log-viewer-workflows";
  const transcript = path.join(os.homedir(), ".claude", "projects", slug, "session.jsonl");
  const root = path.join(SANDBOX, "claude-1000");
  const task = path.join(root, slug, "session", "tasks", "abc.output");
  fs.mkdirSync(path.dirname(task), { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(
    path.join(state, "flows.json"),
    JSON.stringify({
      flows: [
        {
          project,
          cwd,
          implementerPath: transcript,
          rounds: [],
        },
      ],
    }),
  );
  fs.writeFileSync(task, "done\n");

  const meta = describe("claude-tasks", root, task, fs.statSync(task));
  expect(meta.project).toBe(identity.project);
  expect(meta.worktree).toBe("live-log-viewer-workflows");
});

test("conversation prompts stay in the search-only metadata path", () => {
  const root = path.join(SANDBOX, "codex-first-prompt");
  const transcript = path.join(root, "session.jsonl");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({
    type: "event_msg",
    payload: { type: "user_message", message: "Investigate cobalt orchard" },
  }) + "\n");

  const stat = fs.statSync(transcript);
  expect(describe("codex-sessions", root, transcript, stat)).toEqual(expect.objectContaining({
    title: "Investigate cobalt orchard",
  }));
  expect(searchTextForTranscript(transcript, stat.size, "codex")).toEqual({
    title: "Investigate cobalt orchard",
    firstPrompt: "Investigate cobalt orchard",
  });
});

test("a Codex description carries the provider-fork source from the first session_meta row (#708)", () => {
  const sourceId = "019f9557-0000-\x37000-8000-00000000aaaa";
  const forkId = "019f9c11-0000-\x37000-8000-00000000bbbb";
  const root = path.join(SANDBOX, "codex-fork-metadata");
  const fork = path.join(root, `rollout-${forkId}.jsonl`);
  const plain = path.join(root, `rollout-${sourceId}.jsonl`);
  fs.mkdirSync(root, { recursive: true });
  /* A fork is a full snapshot: its own header comes first and the source
     conversation's replayed `session_meta` follows. The description must report
     row one, or migration reconciliation loses the edge back to the source. */
  fs.writeFileSync(fork, [
    JSON.stringify({ type: "session_meta", payload: { id: forkId, forked_from_id: sourceId, cwd: "/repo/fork-metadata" } }),
    JSON.stringify({ type: "session_meta", payload: { id: sourceId, cwd: "/repo/fork-metadata" } }),
    "",
  ].join("\n"));
  fs.writeFileSync(plain, JSON.stringify({ type: "session_meta", payload: { id: sourceId, cwd: "/repo/fork-metadata" } }) + "\n");

  expect(describe("codex-sessions", root, fork, fs.statSync(fork))).toMatchObject({
    nativeForkSourceThreadId: sourceId,
    nativeParentThreadId: null,
  });
  /* An ordinary rollout reports a resolved absence, never an absent field: a
     consumer distinguishes "read, no fork" from "nobody has read this yet". */
  expect(describe("codex-sessions", root, plain, fs.statSync(plain)).nativeForkSourceThreadId).toBeNull();
});

/* ── OpenClaw (#1207) ──────────────────────────────────────────────────────
   Every identifier below is invented; no OpenClaw record was copied. */

const OPENCLAW_STATE = path.join(SANDBOX, "openclaw-state");

function openclawTranscript(name: string, cwd: string, prompt: string): string {
  const sessions = path.join(OPENCLAW_STATE, "agents", "primary", "sessions");
  const transcript = path.join(sessions, name);
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: "session", version: 3, id: "oc-header-" + name, timestamp: "2026-08-27T09:00:00.000Z", cwd }),
    JSON.stringify({
      type: "message",
      id: "oc-user-1",
      parentId: null,
      timestamp: "2026-08-27T09:00:01.000Z",
      message: { role: "user", content: prompt, timestamp: "2026-08-27T09:00:01.000Z" },
    }),
  ].join("\n") + "\n");
  return transcript;
}

function withOpenclawStateDir<T>(state: string, run: () => T): T {
  const previous = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = state;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previous;
  }
}

test("an OpenClaw transcript is titled and searched by its first prompt", () => {
  const workspace = path.join(OPENCLAW_STATE, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const transcript = openclawTranscript("oc-session-title.jsonl", workspace, "Draft the cobalt orchard note");
  const root = path.dirname(transcript);
  const stat = fs.statSync(transcript);

  withOpenclawStateDir(OPENCLAW_STATE, () => {
    expect(describe("openclaw-sessions", root, transcript, stat)).toMatchObject({
      title: "Draft the cobalt orchard note",
      engine: "openclaw",
      fmt: "openclaw",
      kind: "session",
      cwd: workspace,
      sessionStartedAt: "2026-08-27T09:00:00.000Z",
    });
  });
  expect(searchTextForTranscript(transcript, stat.size, "openclaw")).toEqual({
    title: "Draft the cobalt orchard note",
    firstPrompt: "Draft the cobalt orchard note",
  });
});

/* The invariant AGENTS.md names: the workspace is itself a remote-less git
   repository, so the ordinary resolvers would mint `repo-…` while it exists and
   `dir-…` once it is gone, fragmenting every channel-bound session at once. The
   fixture is reached through a symlink so a `realpathSync` regression — which
   resolves while the path exists and stops once it does not — fails the case. */
test("the OpenClaw workspace keeps one project identity before and after deletion", () => {
  useStateDirectory("openclaw-workspace-identity");
  const state = path.join(SANDBOX, "openclaw-deletion", "real-state");
  const link = path.join(SANDBOX, "openclaw-deletion", "linked-state");
  const workspace = path.join(link, "workspace");
  fs.mkdirSync(path.join(state, "workspace", ".git"), { recursive: true });
  fs.symlinkSync(state, link);
  /* The measured workspace is a real git repository with no `origin`, which is
     exactly the shape that mints `repo-…` alive and `dir-…` once deleted. */
  fs.writeFileSync(path.join(state, "workspace", ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(state, "workspace", ".git", "config"), "[core]\n\tbare = false\n");

  const alive = withOpenclawStateDir(link, () => projectInfoFromCwd(workspace, "openclaw-alive"));
  expect(alive).toEqual({ project: expect.stringMatching(/^dir-[0-9a-f]{32}$/), displayName: "OpenClaw" });
  expect(withOpenclawStateDir(link, () => projectRootForCwd(workspace))).toBeUndefined();

  fs.rmSync(state, { recursive: true, force: true });
  /* A directory symlink on Windows is removed with rmdir, not unlink; Bun's
     `rm` answers EFAULT for one. The recogniser under test is platform-neutral,
     so only its teardown forks. */
  if (WINDOWS_ONLY) fs.rmdirSync(link);
  else fs.rmSync(link, { force: true });
  expect(fs.existsSync(workspace)).toBe(false);

  const dead = withOpenclawStateDir(link, () => projectInfoFromCwd(workspace, "openclaw-dead"));
  expect(dead).toEqual(alive!);
});

test("a repository nested under the OpenClaw workspace keeps repository attribution", () => {
  useStateDirectory("openclaw-nested-repository");
  const state = path.join(SANDBOX, "openclaw-nested", "state");
  const workspace = path.join(state, "workspace");
  const nested = path.join(workspace, "checkout");
  fs.mkdirSync(nested, { recursive: true });
  const identity = createRepository(nested, "ssh://git@example.invalid/team/openclaw-nested.git");

  withOpenclawStateDir(state, () => {
    expect(projectInfoFromCwd(nested, "openclaw-nested")).toMatchObject({ project: identity.project });
    expect(projectForCwd(workspace)).toMatch(/^dir-[0-9a-f]{32}$/);
  });
});

test("the OpenClaw overlay routes a transcript's workspace cwd through the recognizer", () => {
  useStateDirectory("openclaw-overlay");
  const state = path.join(SANDBOX, "openclaw-overlay-state");
  const workspace = path.join(state, "workspace");
  const sessions = path.join(state, "agents", "primary", "sessions");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(sessions, { recursive: true });
  const transcript = path.join(sessions, "oc-session-overlay.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({
    type: "session",
    version: 3,
    id: "oc-header-overlay",
    timestamp: "2026-08-27T09:00:00.000Z",
    cwd: workspace,
  }) + "\n");

  withOpenclawStateDir(state, () => {
    expect(describe("openclaw-sessions", sessions, transcript, fs.statSync(transcript), "openclaw-overlay")).toMatchObject({
      project: projectForCwd(workspace)!,
      projectName: "OpenClaw",
      projectRoot: null,
    });
  });
});

test("a workspace directory outside any OpenClaw state directory is not recognized", () => {
  useStateDirectory("openclaw-foreign-workspace");
  const foreign = path.join(SANDBOX, "not-openclaw", "workspace");
  fs.mkdirSync(foreign, { recursive: true });
  const info = withOpenclawStateDir(path.join(SANDBOX, "openclaw-elsewhere"), () =>
    projectInfoFromCwd(foreign, "openclaw-foreign"));
  expect(info).toMatchObject({ displayName: "workspace" });
});

test("every handoff digest groups under one project, live or deleted, never a lookalike named cwd", () => {
  /* Each seat rotation's digest runs in `<state>/orchestrator/handoff-digests/<request>/cwd`,
     removed when it finishes. By the directory rule each was a project of its
     own, and the activity page listed dozens of rows all named `cwd`. */
  useStateDirectory("handoff-digest-state");
  const container = path.join(SANDBOX, "digest-home", "state", "orchestrator", "handoff-digests");
  const live = path.join(container, crypto.randomUUID(), "cwd");
  fs.mkdirSync(live, { recursive: true });
  const deleted = path.join(container, "rotate-seat-to-next", "cwd");
  const another = path.join(container, crypto.randomUUID(), "cwd");
  const infos = [live, deleted, another].map((cwd) => projectInfoFromCwd(cwd, "handoff-digest"));
  expect(new Set(infos.map((info) => info?.project)).size).toBe(1);
  expect(infos[0]).toMatchObject({ displayName: "Handoff digests" });
  expect(infos[0]!.project.startsWith("dir-")).toBeTrue();
  /* A directory that merely has the same leaf stays its own project. */
  const plain = path.join(SANDBOX, "digest-home", "elsewhere", "cwd");
  fs.mkdirSync(plain, { recursive: true });
  expect(projectInfoFromCwd(plain, "handoff-digest")?.project).not.toBe(infos[0]!.project);
});

test("first scan of a sibling worktree descendant records it before outside deletion", () => {
  const state = useStateDirectory("outside-removal-state");
  const repo = path.join(SANDBOX, "outside-repository");
  const identity = createRepository(repo);
  const checkout = repo + "-lane-12";
  const cwd = path.join(checkout, "src", "nested");
  fs.mkdirSync(cwd, { recursive: true });
  /* A cached negative result must not hide a newly-linked checkout. */
  expect(projectInfoFromCwd(cwd)?.project.startsWith("dir-")).toBe(true);
  fs.writeFileSync(path.join(checkout, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "lane-12")}\n`);
  expect(projectInfoFromCwd(cwd)).toMatchObject({ project: identity.project, displayName: identity.displayName, worktree: "lane-12" });
  expect(worktreeMapStore.read(path.join(state, "worktree-map.json"))[checkout]).toEqual({ repo, worktree: "lane-12" });
  fs.rmSync(checkout, { recursive: true });
  globalCache("project-info-cwd-v2").clear();
  globalCache("worktree-git").clear();
  expect(projectInfoFromCwd(cwd)).toMatchObject({ project: identity.project, displayName: identity.displayName, worktree: "lane-12" });
});

test.each(["ordinary", "separate", "refreshed"])("a real linked sibling with %s Git ownership survives removal in a fresh resolver", layout => {
  const separate = layout !== "ordinary";
  const mapOnly = layout === "refreshed";
  const state = useStateDirectory(`git-outside-removal-state-${layout}`);
  const repo = path.join(SANDBOX, `git-outside-repository-${layout}`);
  const checkout = repo + "-review";
  fs.mkdirSync(repo);
  const env = { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=", "-C", repo, ...args], { env, encoding: "utf8" });
    expect(result.status).toBe(0);
  };
  git("init", ...(separate ? ["--separate-git-dir=" + repo + "-git-data"] : []));
  git("commit", "--allow-empty", "-m", "fixture");
  git("remote", "add", "origin", "https://example.invalid/team/widgets.git");
  const identity = projectIdentityFromRepositoryRoot(repo)!;
  if (!mapOnly) expect(projectInfoFromCwd(repo)).toMatchObject({ project: identity.project, repo });
  // A second checkout with the same remote cannot establish common-directory ownership.
  const clone = path.join(SANDBOX, `git-unrelated-clone-${layout}`);
  createRepository(clone, "https://example.invalid/team/widgets.git");
  expect(projectInfoFromCwd(clone)?.project).toBe(identity.project);
  expect(fs.existsSync(path.join(state, "worktree-map.json"))).toBe(false);
  git("worktree", "add", "--detach", checkout);
  const previous = repo + "-lane-1";
  if (mapOnly) {
    // This process loaded the map before another observer knew the repository.
    projectInfoFromCwd(path.join(state, "absent"));
    git("worktree", "add", "--detach", previous);
    const writerScript = `const { projectInfoFromCwd, recordWorktreeResolution } = await import(${JSON.stringify(path.join(import.meta.dir, "describe.ts"))});`
      + `projectInfoFromCwd(${JSON.stringify(repo)});`
      + `if (!recordWorktreeResolution(${JSON.stringify(previous)})) throw Error("fixture observation failed");`;
    const writer = spawnSync(process.execPath, ["-e", writerScript], { cwd: path.resolve(import.meta.dir, "../../.."), env, encoding: "utf8" });
    expect(writer.status).toBe(0);
    git("worktree", "remove", previous);
  }
  const cwd = path.join(checkout, "src"); fs.mkdirSync(cwd);
  const transcript = path.join(state, "session.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd } }) + "\n");
  expect(describe("codex-sessions", state, transcript, fs.statSync(transcript))).toMatchObject({
    project: identity.project, projectName: identity.displayName, projectRoot: repo, worktree: path.basename(checkout),
  });
  const map = worktreeMapStore.read(path.join(state, "worktree-map.json"));
  expect(map[checkout]).toEqual({ repo, worktree: path.basename(checkout) });
  if (mapOnly) expect(map[previous]).toEqual({ repo, worktree: path.basename(previous) });
  fs.rmdirSync(cwd);
  git("worktree", "remove", checkout);
  const script = `const { projectInfoFromCwd } = await import(${JSON.stringify(path.join(import.meta.dir, "describe.ts"))});`
    + `console.log(JSON.stringify(projectInfoFromCwd(${JSON.stringify(cwd)})));`;
  const result = spawnSync(process.execPath, ["-e", script], { cwd: path.resolve(import.meta.dir, "../../.."), env: { ...env, LLV_STATE_DIR: state }, encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout.trim())).toMatchObject({ project: identity.project, displayName: identity.displayName });
});

test("a reused arbitrary checkout path replaces its stale ordinary mapping before deletion", () => {
  const state = useStateDirectory("reused-worktree-state");
  const repoA = path.join(SANDBOX, "reused-worktree-repo-a"), repoB = path.join(SANDBOX, "reused-worktree-repo-b");
  const checkout = path.join(SANDBOX, "reused-worktree-checkout");
  const env = { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const git = (repo: string, ...args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=", "-C", repo, ...args], { env, encoding: "utf8" });
    expect(result.status).toBe(0);
  };
  for (const repo of [repoA, repoB]) {
    fs.mkdirSync(repo);
    const init = spawnSync("git", ["-c", "core.hooksPath=", "-C", repo, "init"], { env, encoding: "utf8" });
    expect(init.status).toBe(0);
    git(repo, "commit", "--allow-empty", "-m", "fixture");
    git(repo, "remote", "add", "origin", `https://example.invalid/team/${path.basename(repo)}.git`);
  }
  const identityB = projectIdentityFromRepositoryRoot(repoB)!;
  git(repoA, "worktree", "add", "--detach", checkout);
  expect(recordWorktreeResolution(checkout)).toEqual({ repo: repoA, worktree: path.basename(checkout) });
  git(repoA, "worktree", "remove", checkout);
  git(repoB, "worktree", "add", "--detach", checkout);
  expect(recordWorktreeResolution(checkout)).toEqual({ repo: repoB, worktree: path.basename(checkout) });
  fs.rmSync(checkout, { recursive: true });
  const resolver = `const { projectInfoFromCwd } = await import(${JSON.stringify(path.join(import.meta.dir, "describe.ts"))});`
    + `console.log(JSON.stringify(projectInfoFromCwd(${JSON.stringify(checkout)})));`;
  const result = spawnSync(process.execPath, ["-e", resolver], { cwd: path.resolve(import.meta.dir, "../../.."), env: { ...env, LLV_STATE_DIR: state }, encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout.trim())).toMatchObject({ project: identityB.project, repo: repoB, worktree: path.basename(checkout) });
});

test.each(["direct", "container"])("a removed sibling inside an enclosing repository keeps its saved owner (%s)", layout => {
  const state = useStateDirectory(`enclosing-repository-${layout}`);
  const outer = path.join(SANDBOX, `enclosing-${layout}`);
  const parent = layout === "direct" ? outer : path.join(outer, "checkouts");
  const repo = path.join(parent, "widgets");
  const checkout = repo + "-review";
  const cwd = path.join(checkout, "src");
  fs.mkdirSync(repo, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const git = (root: string, ...args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=", "-C", root, ...args], { env, encoding: "utf8" });
    expect(result.status).toBe(0);
  };
  for (const [root, name] of [[outer, "outer"], [repo, "widgets"]]) {
    git(root, "init");
    git(root, "commit", "--allow-empty", "-m", "fixture");
    git(root, "remote", "add", "origin", `https://example.invalid/team/${name}.git`);
  }
  const identity = projectIdentityFromRepositoryRoot(repo)!;
  expect(projectIdentityFromRepositoryRoot(outer)?.project).not.toBe(identity.project);
  git(repo, "worktree", "add", "--detach", checkout);
  fs.mkdirSync(cwd);
  const script = `const { projectInfoFromCwd, projectRootForCwd } = await import(${JSON.stringify(path.join(import.meta.dir, "describe.ts"))});`
    + `console.log(JSON.stringify({ info: projectInfoFromCwd(${JSON.stringify(cwd)}), root: projectRootForCwd(${JSON.stringify(cwd)}) }));`;
  const resolveFresh = () => {
    const result = spawnSync(process.execPath, ["-e", script], { cwd: path.resolve(import.meta.dir, "../../.."), env, encoding: "utf8" });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout.trim());
  };
  const live = resolveFresh();
  expect(live).toMatchObject({ info: { project: identity.project, displayName: identity.displayName, repo }, root: repo });
  expect(worktreeMapStore.read(path.join(state, "worktree-map.json"))[checkout]).toEqual({ repo, worktree: path.basename(checkout) });
  fs.rmdirSync(cwd);
  git(repo, "worktree", "remove", checkout);
  expect(fs.existsSync(checkout)).toBe(false);
  expect(resolveFresh()).toEqual(live);
});

test("a remembered sibling cannot claim descendants of an independent nested repository", () => {
  useStateDirectory("nested-repository-memory");
  const repo = path.join(SANDBOX, "memory-parent");
  const parent = createRepository(repo);
  const checkout = repo + "-review";
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "review")}\n`);
  expect(projectInfoFromCwd(checkout)?.project).toBe(parent.project);
  const nested = path.join(checkout, "foreign");
  const cwd = path.join(nested, "src"); fs.mkdirSync(cwd, { recursive: true });
  expect(projectInfoFromCwd(cwd)?.project).toBe(parent.project); // Warm the overlay before the nested repository appears.
  const foreign = createRepository(nested, "https://example.invalid/team/foreign.git");
  expect(projectInfoFromCwd(cwd)).toMatchObject({ project: foreign.project, repo: nested });
  expect(projectRootForCwd(cwd)).toBe(nested);
  globalCache("project-info-cwd-v2").clear();
  expect(projectInfoFromCwd(cwd)).toMatchObject({ project: foreign.project, repo: nested });
});

test("a path-recognized live checkout is recorded on its first observation", () => {
  const state = useStateDirectory("pure-recognizer-first-observation");
  const repo = path.join(SANDBOX, "pure-observation-repository");
  const identity = createRepository(repo);
  const checkout = path.join(repo, ".claude", "worktrees", "lane-14");
  const cwd = path.join(checkout, "src");
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(checkout, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "lane-14")}\n`);
  expect(projectInfoFromCwd(cwd)).toMatchObject({ project: identity.project, displayName: identity.displayName });
  expect(worktreeMapStore.read(path.join(state, "worktree-map.json"))[checkout]).toEqual({ repo, worktree: "lane-14" });
  fs.rmSync(checkout, { recursive: true });
  expect(projectInfoFromCwd(cwd)).toMatchObject({ project: identity.project, displayName: identity.displayName });
});


test("deleted worktree still groups under its parent repo after SQLite import", () => {
  const state = useStateDirectory("slice6-deleted-checkout");
  const repo = path.join(SANDBOX, "slice6-parent");
  const identity = createRepository(repo);
  const cwd = path.join(SANDBOX, "slice6-arbitrary-checkout");
  const file = path.join(state, "worktree-map.json");
  fs.writeFileSync(file, JSON.stringify({ [cwd]: { repo, worktree: "slice6-lane" } }));
  worktreeMapStore.importLegacy(file);
  expect(fs.existsSync(cwd)).toBe(false);
  globalCache("project-info-cwd-v2").clear();
  globalCache("worktree-git").clear();
  expect(projectInfoFromCwd(path.join(cwd, "src"))).toMatchObject({ project: identity.project, repo, worktree: "slice6-lane" });
});


test("deleted Codex worktree keeps its parent repository project via recorded worktree memory", () => {
  useStateDirectory("deleted-codex-worktree-parent");
  const base = path.join(SANDBOX, "codex-deleted-parent");
  const repo = path.join(base, "main-repo");
  const sessions = path.join(base, "sessions");
  fs.mkdirSync(repo, { recursive: true });
  const git = (args: string[]) => {
    const res = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "-C", repo, ...args], { encoding: "utf8" });
    if (res.status !== 0) throw new Error(res.stderr);
  };
  git(["init", "-q", "-b", "main"]);
  git(["commit", "--allow-empty", "-qm", "initial"]);
  git(["remote", "add", "origin", "https://example.invalid/team/native-fixture.git"]);
  const codexCheckout = path.join(base, ".codex", "worktrees", "f1a2", "main-repo");
  fs.mkdirSync(path.dirname(codexCheckout), { recursive: true });
  git(["worktree", "add", "-q", "-b", "fixture-codex", codexCheckout, "main"]);

  const parent = projectInfoFromCwd(repo)!;
  const transcript = path.join(sessions, "ag-codex-wt-1", "events.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: "session.start", data: { cwd: codexCheckout } })}\n${JSON.stringify({ type: "user.message", data: { content: "hi" } })}\n`);

  const liveEntry = describe("antigravity-sessions", sessions, transcript, fs.statSync(transcript));
  expect(liveEntry.project).toBe(parent.project);
  expect(liveEntry.projectName).toBe(parent.displayName);
  persistWorktreeMap();

  git(["worktree", "remove", "--force", codexCheckout]);
  expect(fs.existsSync(codexCheckout)).toBe(false);
  globalCache("project-info-cwd-v2").clear();
  globalCache("worktree-git").clear();
  globalCache("project-overlay-v1").clear();

  const deletedEntry = describe("antigravity-sessions", sessions, transcript, fs.statSync(transcript));
  expect(deletedEntry.project).toBe(parent.project);
  expect(deletedEntry.projectName).toBe(parent.displayName);
  expect(projectRootForCwd(codexCheckout)).toBe(repo);
});

test("relay media refs are excluded from catalog titles and search prompts", async () => {
  const { conversationSearchText } = await import("./describe");
  const ref = `media_${"a".repeat(32)}`;
  for (const [engine, row] of [
    ["claude", { type: "user", message: { content: `Inspect ${ref}` } }],
    ["codex", { type: "event_msg", payload: { type: "user_message", message: `Inspect ${ref}` } }],
  ] as const) {
    const text = conversationSearchText(JSON.stringify(row), engine);
    expect(text.firstPrompt).toContain("Inspect"); expect(JSON.stringify(text)).not.toContain(ref);
  }
});

test("a deleted worktree still groups under its parent repo through a deleted checkout", () => {
  useStateDirectory("chain");
  const repo = path.join(SANDBOX, "outer");
  const parent = path.join(SANDBOX, "middle");
  const child = path.join(SANDBOX, "inner");
  const identity = createRepository(repo);
  for (const [cwd, target] of [[parent, repo], [child, parent]] as const) {
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, ".git"), `gitdir: ${path.join(target, ".git", "worktrees", path.basename(cwd))}\n`);
    expect(recordWorktreeResolution(cwd)?.repo).toBe(target);
  }
  expect(projectInfoFromCwd(child)).toMatchObject({ repo, project: identity.project, worktree: "inner" });
  for (const cwd of [child, parent]) fs.rmSync(cwd, { recursive: true });
  for (const cwd of [path.join(child, "src"), path.join(parent, ".worktrees", "inner")]) {
    expect(projectInfoFromCwd(cwd)).toMatchObject({ repo, project: identity.project, worktree: "inner" });
    expect(projectRootForCwd(cwd)).toBe(repo);
  }
});

test("replayed cycles stop and a new independent repository owns a reused parent", () => {
  useStateDirectory("chain-cycle");
  const a = path.join(SANDBOX, "cycle-a");
  const b = path.join(SANDBOX, "cycle-b");
  recordRecoveredWorktrees([{ cwd: a, repo: b, worktree: "a" }, { cwd: b, repo: a, worktree: "b" }]);
  expect(projectRootForCwd(a)).toBeUndefined();
  expect(projectInfoFromCwd(a)?.project).toBe(directoryProjectId(a));
  const identity = createRepository(b);
  expect(projectInfoFromCwd(path.join(a, "src"))).toMatchObject({ repo: b, project: identity.project });
});
