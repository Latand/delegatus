import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { directoryContainsOpenCodeSource } from "./opencodeNative";
import { claudeProjectRootFor, scanRootEntries } from "./roots";

function companionDir(filePath: string): string | null {
  const root = claudeProjectRootFor(filePath) ?? claudeProjectRootFor(path.dirname(filePath));
  if (!root) return null;
  const rel = path.relative(root, filePath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length !== 2 || !filePath.endsWith(".jsonl")) return null;
  return filePath.slice(0, -".jsonl".length);
}

async function pruneEmptyDirs(filePath: string): Promise<void> {
  const root = scanRootEntries().map(([, candidate]) => candidate).find((candidate) => filePath.startsWith(candidate + path.sep));
  if (!root) return;
  let dir = path.dirname(filePath);
  while (dir !== root && dir.startsWith(root + path.sep)) {
    try {
      await fs.rmdir(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

async function removeCompanionAndPrune(target: string, dir: string | null): Promise<void> {
  // An OPENCODE_DB override can put a read-only store inside a companion.
  if (dir && !directoryContainsOpenCodeSource(dir)) await fs.rm(dir, { recursive: true, force: true });
  await pruneEmptyDirs(target);
}

export async function removeTranscriptFromDisk(target: string): Promise<void> {
  const dir = companionDir(target);
  try {
    await fs.unlink(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await removeCompanionAndPrune(target, dir);
}

interface ProjectDeleteOperations {
  rename: typeof fs.rename;
  rm: typeof fs.rm;
}

export async function removeProjectTranscriptsFromDisk(
  targets: readonly string[],
  operations: ProjectDeleteOperations = { rename: fs.rename, rm: fs.rm },
): Promise<void> {
  const staged: Array<{ target: string; staged: string; companion: string | null }> = [];
  const deepestFirst = [...targets].sort((left, right) => right.split(path.sep).length - left.split(path.sep).length);
  try {
    for (const target of deepestFirst) {
      const stagedPath = `${target}.llv-delete-${crypto.randomUUID()}`;
      const companion = companionDir(target);
      await operations.rename(target, stagedPath);
      staged.push({ target, staged: stagedPath, companion });
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const item of staged.reverse()) {
      try { await operations.rename(item.staged, item.target); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    }
    if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "project deletion rollback failed");
    throw error;
  }
  const cleanupErrors: unknown[] = [];
  for (const item of staged) {
    try {
      await operations.rm(item.staged, { force: true });
      await removeCompanionAndPrune(item.target, item.companion);
    } catch (error) {
      cleanupErrors.push(error);
      try { await operations.rename(item.staged, item.target); } catch (restoreError) { cleanupErrors.push(restoreError); }
    }
  }
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "project deletion cleanup failed");
}
