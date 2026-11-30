import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, test } from "bun:test";

import { browseDirectory } from "./directorySuggestions";

const SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-directory-browse-")));
const ROOT = path.join(SANDBOX, "repos");
const OUTSIDE = path.join(SANDBOX, "outside");

fs.mkdirSync(path.join(ROOT, "atlas", ".git"), { recursive: true });
fs.mkdirSync(path.join(ROOT, "notes", "drafts"), { recursive: true });
fs.mkdirSync(path.join(ROOT, ".cache"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "readme.txt"), "not a folder");
fs.mkdirSync(path.join(OUTSIDE, "secret"), { recursive: true });
fs.symlinkSync(OUTSIDE, path.join(ROOT, "link-out"));
/* A linked worktree carries a `.git` file, not a directory. */
fs.mkdirSync(path.join(ROOT, "worktree"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "worktree", ".git"), "gitdir: /elsewhere\n");

afterAll(() => fs.rmSync(SANDBOX, { recursive: true, force: true }));

test("a folder inside the bound lists its folders, marks checkouts and hides dot folders and files", () => {
  const answer = browseDirectory(ROOT, [ROOT]);
  expect(answer.directory).toBe(ROOT);
  expect(answer.entries).toEqual([
    { path: path.join(ROOT, "atlas"), name: "atlas", repository: true },
    { path: path.join(ROOT, "notes"), name: "notes", repository: false },
    { path: path.join(ROOT, "worktree"), name: "worktree", repository: true },
  ]);
  expect(answer.truncated).toBe(false);
});

test("the parent is offered while it is inside the bound, and the root's parent is the places list", () => {
  expect(browseDirectory(path.join(ROOT, "notes"), [ROOT]).parent).toBe(ROOT);
  expect(browseDirectory(ROOT, [ROOT]).parent).toBeNull();
});

test("nothing, or anything outside the bound, answers with the roots themselves", () => {
  for (const request of [null, OUTSIDE, path.join(ROOT, "link-out"), path.join(ROOT, "..", "outside"), "relative/path"]) {
    const answer = browseDirectory(request, [ROOT]);
    expect(answer.directory).toBeNull();
    expect(answer.entries.map((entry) => entry.path)).toEqual([ROOT]);
  }
});
