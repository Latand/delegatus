import { isRelayConversationDir } from "@/lib/externalRelay/conversationPrivacy";
import { mapCooperatively } from "@/lib/cooperative";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { projectIdentityFromRepositoryRoot, repositoryRootForPath } from "@/lib/projects/identity";

import { describeOpenCodeSession, projectInfoForOpenCodeSession, type FileDescription } from "./describe";
import {
  OPENCODE_ROOT, openCodeDataDirectory, openCodeDatabasePath, openCodePath, openCodeSessionId,
  lastOpenCodeSessions, openCodeSourceStamp, readOpenCodeInventory, readOpenCodeNativeSession,
  type OpenCodeSession,
} from "./opencodeNative";
import { readProjectCatalog } from "./projectCatalogStore";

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

function projectForSession({ cwd, gitProject }: OpenCodeSession, dataRoots: readonly string[]) {
  if (gitProject) {
    const liveRepository = repositoryRootForPath(cwd);
    if (liveRepository) {
      const identity = projectIdentityFromRepositoryRoot(liveRepository);
      // OpenCode v2.4.5 derives a Git project ID from its normalized origin.
      // This check detects a replaced recorded repository even when its old
      // worktree has disappeared and the repository path itself was reused.
      if (identity?.canonicalRemote && !identity.canonicalRemote.startsWith("local:")
        && createHash("sha1").update(`git-remote:${identity.canonicalRemote}`).digest("hex") !== gitProject.id) return null;
    }
    for (const data of dataRoots) {
      const container = path.join(data, "worktree", gitProject.id.slice(0, 6));
      const relative = path.relative(container, cwd);
      const name = relative.split(path.sep)[0];
      if (name && name !== ".." && !path.isAbsolute(relative)) {
        const info = projectInfoForOpenCodeSession(cwd, { checkout: path.join(container, name), repository: gitProject.repository });
        return info && nativeRepositoryMatches(gitProject.id, gitProject.repository) ? info : null;
      }
    }
    // OpenCode can record sessions from arbitrary Git worktrees too. Apply
    // the saved repository relation even when the cwd is outside its managed
    // <data>/worktree container.
    const info = projectInfoForOpenCodeSession(cwd, { checkout: cwd, repository: gitProject.repository });
    return info && nativeRepositoryMatches(gitProject.id, gitProject.repository) ? info : null;
  }
  return projectInfoForOpenCodeSession(cwd);
}

function nativeRepositoryMatches(id: string, repository: string): boolean {
  const identity = projectIdentityFromRepositoryRoot(repositoryRootForPath(repository) ?? repository);
  if (!identity?.canonicalRemote || identity.canonicalRemote.startsWith("local:")) return true;
  return createHash("sha1").update(`git-remote:${identity.canonicalRemote}`).digest("hex") === id;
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
  const entries = await mapCooperatively(sessions.filter(session => visibleCwd(session.cwd)), session => {
    const project = projectForSession(session, dataRoots);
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

export function readOpenCodeSnapshot(pathname: string): OpenCodeSnapshot | null {
  const sessionId = openCodeSessionId(pathname);
  const filename = openCodeDatabasePath();
  if (!sessionId || !filename) return null;
  const stamp = openCodeSourceStamp(filename);
  if (!stamp) return null;
  const cached = snapshots.get(pathname);
  snapshots.delete(pathname);
  // Check attribution even while the database is unchanged. Git/worktree
  // resolution can change independently of the native message rows.
  const admits = (session: OpenCodeSession) => {
    if (!visibleCwd(session.cwd)) return false;
    const project = projectForSession(session, openCodeDataRoots());
    return project !== null && openCodePath(session, filename, project.project) === pathname;
  };
  if (cached?.stamp === stamp) {
    if (!admits(cached.session)) return null;
    snapshots.set(pathname, cached);
    return cached;
  }
  let admitted: OpenCodeSession | undefined;
  const read = readOpenCodeNativeSession(filename, sessionId, session => {
    if (!admits(session)) return false;
    admitted = session;
    return true;
  });
  if (!read?.value || !admitted) return null;
  if (snapshots.size >= MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
  const snapshot = {
    data: read.value, stamp: read.stamp, cwd: admitted.cwd, session: admitted,
    revision: createHash("sha256").update(read.value).digest("hex"),
  };
  snapshots.set(pathname, snapshot);
  return snapshot;
}
