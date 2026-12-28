import fs from "node:fs/promises";
import path from "node:path";

/** What a folder's `.git` entry can hold. Judged from the files themselves: Git
 * gives the same "not a git repository" for an aborted init and for a repository
 * that lost its HEAD. Anything this cannot prove empty may hold history. */
export type GitMetadataState = "absent" | "unfinished" | "may-hold-history";

/** Names `git init` writes before the directory becomes a repository. HEAD is
 * not one of them: Git writes it last, so a HEAD means more was there. */
const INIT_ENTRIES = new Set(["HEAD.lock", "config", "config.lock", "description", "hooks", "info", "branches", "objects", "refs"]);
const MAX_ENTRIES = 1024;

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

/** True only when the tree below holds directories and nothing else. */
async function onlyDirectories(root: string): Promise<boolean> {
  const pending = [root];
  for (let seen = 0; pending.length;) {
    const directory = pending.pop()!;
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || ++seen > MAX_ENTRIES) return false;
      pending.push(path.join(directory, entry.name));
    }
  }
  return true;
}

export async function gitMetadataState(entry: string): Promise<GitMetadataState> {
  try {
    // A file or a link points at a repository somewhere else, even when that
    // place is missing right now.
    if (!(await fs.lstat(entry)).isDirectory()) return "may-hold-history";
  } catch (error) { return missing(error) ? "absent" : "may-hold-history"; }
  try {
    for (const child of await fs.readdir(entry, { withFileTypes: true })) {
      if (!INIT_ENTRIES.has(child.name)) return "may-hold-history";
      if ((child.name === "objects" || child.name === "refs")
        && !(child.isDirectory() && await onlyDirectories(path.join(entry, child.name)))) return "may-hold-history";
    }
    return "unfinished";
  } catch { return "may-hold-history"; }
}

/** Git's words for metadata it found and cannot use as a repository, under
 * LC_ALL=C. Ownership, permission and format refusals read differently: moving
 * a repository Git merely declines to open would be the wrong advice. */
export function namesBrokenGitMetadata(stderr: string): boolean {
  return /not a git repository|invalid gitfile format|gitfile does not point to a valid repository/i.test(stderr);
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** The one command that repairs broken metadata without losing any of it. The
 * copy goes beside the folder, so no later commit there can pick it up. The
 * command comes early because launch refusals are cut to a bounded length. */
export async function brokenGitMetadataMessage(folder: string): Promise<string> {
  let backup = folder + ".git-backup";
  for (let n = 2; await fs.lstat(backup).then(() => true, error => !missing(error)); n++) backup = `${folder}.git-backup-${n}`;
  return `Git metadata in this folder is not a working repository but may hold history, so it was left untouched. Run this, then try again: mv ${shellQuote(path.join(folder, ".git"))} ${shellQuote(backup)}`;
}
