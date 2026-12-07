import { isRelayConversationDir } from "@/lib/externalRelay/conversationPrivacy";
import { mapCooperatively } from "@/lib/cooperative";
import { createHash } from "node:crypto";
import path from "node:path";

import { describeOpenCodeSession, projectForCwd } from "./describe";
import {
  OPENCODE_ROOT, openCodeDatabasePath, openCodePath, openCodeSessionId,
  openCodeSourceStamp, readOpenCodeInventory, readOpenCodeNativeSession,
} from "./opencodeNative";

function visibleCwd(cwd: string): boolean {
  return !cwd.split(path.sep).some(isRelayConversationDir);
}

export async function discoverOpenCodeSessions() {
  const filename = openCodeDatabasePath();
  if (!filename) return [];
  const inventory = readOpenCodeInventory(filename);
  if (!inventory) return null;
  const sessions = inventory.sessions.filter(session => visibleCwd(session.cwd));
  return mapCooperatively(sessions, session => {
    const description = describeOpenCodeSession(session.cwd, session.title, session.startedAt);
    return {
      rootName: "opencode-sessions" as const,
      root: OPENCODE_ROOT,
      path: openCodePath(session, filename, description.project),
      // Byte size is reported by the on-demand feed. Discovery reads metadata.
      st: { size: 0, mtimeMs: session.updatedAt },
      description,
    };
  });
}

interface OpenCodeSnapshot {
  data: Buffer;
  stamp: string;
  revision: string;
  cwd: string;
}

const snapshots = new Map<string, OpenCodeSnapshot>();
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
  if (cached?.stamp === stamp) {
    const project = projectForCwd(cached.cwd);
    if (!project || openCodePath({ id: sessionId, cwd: cached.cwd }, filename, project) !== pathname) return null;
    snapshots.set(pathname, cached);
    return cached;
  }
  let cwd = "";
  const read = readOpenCodeNativeSession(filename, sessionId, session => {
    cwd = session.cwd;
    if (!visibleCwd(cwd)) return false;
    const project = projectForCwd(cwd);
    return project !== null && openCodePath(session, filename, project) === pathname;
  });
  if (!read?.value) return null;
  if (snapshots.size >= MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
  const snapshot = {
    data: read.value, stamp: read.stamp, cwd,
    revision: createHash("sha256").update(read.value).digest("hex"),
  };
  snapshots.set(pathname, snapshot);
  return snapshot;
}
