import { isRelayConversationDir } from "@/lib/externalRelay/conversationPrivacy";
import { mapCooperatively } from "@/lib/cooperative";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { projectIdentityFromRepositoryRoot, repositoryGitDirectories, repositoryRootForPath } from "@/lib/projects/identity";

import { describeOpenCodeSession, projectInfoForOpenCodeSession, type FileDescription } from "./describe";
import {
  OPENCODE_ROOT, openCodeDataDirectory, openCodeDatabasePath, openCodePath, openCodeSessionId,
  lastOpenCodeSessions, openCodeSourceStamp, readOpenCodeInventory, readOpenCodeNativeMetadata, readOpenCodeNativeSession,
  type OpenCodeSession,
} from "./opencodeNative";
import { readProjectCatalog } from "./projectCatalogStore";

const runGit = promisify(execFile);

function visibleCwd(cwd: string): boolean {
  return !cwd.split(path.sep).some(isRelayConversationDir);
}

function openCodeDataRoots(): string[] {
  const data = path.resolve(openCodeDataDirectory());
  // OpenCode records canonical directories even when its data root is linked.
  try {
    const physical = fs.realpathSync.native(data);
    if (physical !== data) return [data, physical];
  } catch { /* Data root unavailable. */ }
  return [data];
}

async function projectForSession({ cwd, gitProject }: OpenCodeSession, dataRoots: readonly string[]) {
  if (gitProject) {
    const liveRepository = repositoryRootForPath(cwd);
    // The recorded parent can be replaced independently of a deleted checkout.
    const recordedRepository = repositoryRootForPath(gitProject.repository);
    const repositories = [...new Set([liveRepository, recordedRepository])].filter(repo => repo !== null);
    const matches = await Promise.all(repositories.map(repo => nativeRepositoryMatch(gitProject.id, repo)));
    if (!matches.every(match => match?.())
      || repositoryRootForPath(cwd) !== liveRepository
      || repositoryRootForPath(gitProject.repository) !== recordedRepository) return null;
    for (const data of dataRoots) {
      const container = path.join(data, "worktree", gitProject.id.slice(0, 6));
      const relative = path.relative(container, cwd);
      const name = relative.split(path.sep)[0];
      if (name && name !== ".." && !path.isAbsolute(relative)) {
        return projectInfoForOpenCodeSession(cwd, { checkout: path.join(container, name), repository: gitProject.repository });
      }
    }
    // OpenCode can record sessions from arbitrary Git worktrees too. Apply
    // the saved repository relation even when the cwd is outside its managed
    // <data>/worktree container.
    return projectInfoForOpenCodeSession(cwd, { checkout: cwd, repository: gitProject.repository });
  }
  return projectInfoForOpenCodeSession(cwd);
}

function cachedOpenCodeProjectId(commonDir: string): string | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(path.join(commonDir, "opencode"), fs.constants.O_RDONLY
      | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 256) return undefined;
    const buffer = Buffer.alloc(stat.size + 1);
    const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    return bytes === stat.size ? buffer.toString("utf8", 0, bytes).trim() || undefined : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function gitDirectoryStamp(paths: readonly string[]): string | null {
  try {
    return paths.map(filename => {
      const stat = fs.statSync(filename, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
    }).join("|");
  } catch {
    return null;
  }
}

async function nativeRepositoryMatch(id: string, repository: string): Promise<(() => boolean) | null> {
  const identity = projectIdentityFromRepositoryRoot(repository);
  if (!identity) return null;
  const sameIdentity = () => projectIdentityFromRepositoryRoot(repository)?.canonicalRemote === identity.canonicalRemote;
  if (!identity.canonicalRemote.startsWith("local:")) {
    return createHash("sha1").update(`git-remote:${identity.canonicalRemote}`).digest("hex") === id ? sameIdentity : null;
  }
  const directories = repositoryGitDirectories(repository);
  if (!directories) return null;
  // OpenCode v2.4.5 prefers the ID in the common Git directory, then the
  // first sorted root commit reachable from HEAD.
  const cached = cachedOpenCodeProjectId(directories.commonDir);
  const sameDirectories = () => {
    const current = repositoryGitDirectories(repository);
    return current?.gitDir === directories.gitDir && current.commonDir === directories.commonDir;
  };
  if (cached !== undefined) {
    return cached === id ? () => sameIdentity() && sameDirectories() && cachedOpenCodeProjectId(directories.commonDir) === id : null;
  }
  const paths = [path.join(repository, ".git"), directories.gitDir, directories.commonDir, path.join(directories.gitDir, "HEAD")];
  const stamp = gitDirectoryStamp(paths);
  if (stamp === null) return null;
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^GIT_/i.test(name)) delete env[name];
  }
  try {
    const { stdout } = await runGit("git", [`--git-dir=${directories.gitDir}`, "rev-list", "--max-parents=0", "HEAD", "--"], {
      cwd: repository,
      env: {
        ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
        GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull,
        GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
      },
      encoding: "utf8", timeout: 1000, killSignal: "SIGKILL", maxBuffer: 16 * 1024, windowsHide: true,
    });
    return stdout.trim().split(/\r?\n/u).sort()[0] === id
      ? () => sameIdentity() && sameDirectories() && gitDirectoryStamp(paths) === stamp
        && cachedOpenCodeProjectId(directories.commonDir) === undefined
      : null;
  } catch {
    return null;
  }
}

export interface OpenCodeRawEntry {
  rootName: "opencode-sessions";
  root: string;
  path: string;
  st: { size: number; mtimeMs: number };
  description: FileDescription;
}

function retainedOpenCodeEntries(filename: string): OpenCodeRawEntry[] {
  // A fresh worker can retain the last complete attribution when the native
  // relation is temporarily unreadable. Feeds still require a fresh source.
  const entries: OpenCodeRawEntry[] = [];
  for (const [pathname, file] of readProjectCatalog().files) {
    if (file.rootName !== "opencode-sessions" || !file.cwd || !file.sessionStartedAt || !visibleCwd(file.cwd)) continue;
    const id = openCodeSessionId(pathname);
    if (!id || openCodePath({ id, cwd: file.cwd }, filename, file.project) !== pathname) continue;
    entries.push({
      rootName: "opencode-sessions",
      root: OPENCODE_ROOT,
      path: pathname,
      st: { size: 0, mtimeMs: file.mtimeMs },
      description: describeOpenCodeSession(file.cwd, file.title ?? "", file.sessionStartedAt, {
        project: file.project,
        displayName: file.projectName ?? file.project,
        unresolved: file.projectUnresolved,
        repo: file.projectRoot ?? undefined,
        worktree: file.worktree,
      }),
    });
  }
  return entries;
}

export async function discoverOpenCodeSessions() {
  const filename = openCodeDatabasePath();
  if (!filename) return { entries: [], membership: "" };
  const inventory = readOpenCodeInventory(filename);
  const sessions = inventory?.sessions ?? lastOpenCodeSessions(filename);
  if (!sessions) return { entries: retainedOpenCodeEntries(filename), membership: null };
  const dataRoots = openCodeDataRoots();
  const entries = await mapCooperatively(sessions.filter(session => visibleCwd(session.cwd)), async session => {
    const project = await projectForSession(session, dataRoots);
    if (!project) return null;
    const description = describeOpenCodeSession(session.cwd, session.title, session.startedAt, project);
    return {
      rootName: "opencode-sessions" as const,
      root: OPENCODE_ROOT,
      path: openCodePath(session, filename, description.project),
      // Byte size is reported by the on-demand feed. Discovery reads metadata.
      st: { size: 0, mtimeMs: session.updatedAt },
      description,
    };
  });
  return { entries: entries.filter(entry => entry !== null), membership: inventory?.membership ?? null };
}

interface OpenCodeSnapshot {
  data: Buffer;
  stamp: string;
  revision: string;
  cwd: string;
}

const snapshots = new Map<string, OpenCodeSnapshot & { session: OpenCodeSession }>();
const MAX_SNAPSHOTS = 8;

function retainSnapshot(pathname: string, snapshot: OpenCodeSnapshot & { session: OpenCodeSession }): OpenCodeSnapshot {
  snapshots.delete(pathname);
  if (snapshots.size >= MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
  snapshots.set(pathname, snapshot);
  return snapshot;
}

export async function readOpenCodeSnapshot(pathname: string): Promise<OpenCodeSnapshot | null> {
  const sessionId = openCodeSessionId(pathname);
  const filename = openCodeDatabasePath();
  if (!sessionId || !filename) return null;
  const stamp = openCodeSourceStamp(filename);
  if (!stamp) return null;
  const cached = snapshots.get(pathname);
  // Check attribution even while the database is unchanged. Git/worktree
  // resolution can change independently of the native message rows.
  const admits = async (session: OpenCodeSession) => {
    if (!visibleCwd(session.cwd)) return false;
    const project = await projectForSession(session, openCodeDataRoots());
    return project !== null && openCodePath(session, filename, project.project) === pathname;
  };
  if (cached?.stamp === stamp) {
    if (!await admits(cached.session) || openCodeSourceStamp(filename) !== stamp) return null;
    return retainSnapshot(pathname, cached);
  }
  // Release the metadata transaction before Git can yield. Open a text read
  // only against the source revision that supplied the admitted metadata.
  const metadata = readOpenCodeNativeMetadata(filename, sessionId);
  if (!metadata?.value || !await admits(metadata.value)) return null;
  const read = readOpenCodeNativeSession(filename, sessionId, () => true, metadata.stamp);
  if (!read?.value) return null;
  return retainSnapshot(pathname, {
    data: read.value, stamp: read.stamp, cwd: metadata.value.cwd, session: metadata.value,
    revision: createHash("sha256").update(read.value).digest("hex"),
  });
}
