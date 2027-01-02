import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { createInterface } from "node:readline";
import path from "node:path";

import { projectCurationSnapshot } from "@/lib/projects/curation";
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

async function pruneEmptyDirs(dir: string, protectedRoots: ReadonlySet<string>): Promise<void> {
  const root = scanRootEntries().map(([, candidate]) => candidate).find((candidate) => dir.startsWith(candidate + path.sep));
  if (!root) return;
  while (dir !== root && !protectedRoots.has(dir) && dir.startsWith(root + path.sep)) {
    try {
      await fs.rmdir(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

async function toolImages(dir: string | null, protectedRoots: ReadonlySet<string>, transcript?: string) {
  if (!dir || protectedRoots.has(dir) || directoryContainsOpenCodeSource(dir)
      || !(await fs.lstat(dir).catch(() => null))?.isDirectory()) return [];
  const results = path.join(dir, "tool-results");
  if (protectedRoots.has(results) || !(await fs.lstat(results).catch(() => null))?.isDirectory()) return [];
  const images = (await fs.readdir(results, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.(png|jpe?g|webp|gif)$/i.test(entry.name))
    .map(entry => path.join(results, entry.name));
  // Single-context cleanup can be retried after its transcript is gone.
  // Bulk deletion only owns images explicitly recorded by a tool result.
  if (!transcript || !images.length) return images;
  const references = new Set<string>();
  const input = createReadStream(transcript);
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.includes("toolUseResult")) continue;
      try {
        const result = JSON.parse(line)?.toolUseResult;
        if (typeof result?.filePath === "string") references.add(result.filePath);
      } catch { /* An incomplete record proves no ownership. */ }
    }
  } finally { input.destroy(); }
  return images.filter(image => references.has(image));
}

async function removeCompanionAndPrune(target: string, dir: string | null, protectedRoots: ReadonlySet<string>, images: string[]) {
  // A sibling named after a session may also contain projects and user files.
  if (dir && !protectedRoots.has(dir) && !directoryContainsOpenCodeSource(dir)
      && (await fs.lstat(dir).catch(() => null))?.isDirectory()) {
    const results = path.join(dir, "tool-results");
    if (!protectedRoots.has(results) && (await fs.lstat(results).catch(() => null))?.isDirectory()) {
      for (const image of images) await fs.rm(image, { force: true });
      await pruneEmptyDirs(results, protectedRoots);
    }
    await pruneEmptyDirs(dir, protectedRoots);
  }
  await pruneEmptyDirs(path.dirname(target), protectedRoots);
}

function projectRoots() {
  return new Set(projectCurationSnapshot().manualProjects.map(row => row.root));
}

export async function removeTranscriptFromDisk(target: string): Promise<void> {
  const dir = companionDir(target);
  const roots = projectRoots();
  try {
    await fs.unlink(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await removeCompanionAndPrune(target, dir, roots, await toolImages(dir, roots));
}

interface ProjectDeleteOperations {
  rename: typeof fs.rename;
  rm: typeof fs.rm;
}

// Never overwrite a conversation created at the old name during staging.
async function restore({ staged, target }: { staged: string; target: string }) {
  try {
    await fs.link(staged, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await fs.link(staged, staged + path.extname(target));
  }
  await fs.unlink(staged);
}

export async function removeProjectTranscriptsFromDisk(
  targets: readonly string[],
  operations: ProjectDeleteOperations = { rename: fs.rename, rm: fs.rm },
  validate?: (staged: ReadonlyMap<string, string>) => Promise<void>,
): Promise<void> {
  const staged: Array<{ target: string; staged: string; companion: string | null; images: string[] }> = [];
  const protectedRoots = projectRoots();
  const deepestFirst = [...targets].sort((left, right) => right.split(path.sep).length - left.split(path.sep).length);
  try {
    for (const target of deepestFirst) {
      const stagedPath = `${target}.llv-delete-${crypto.randomUUID()}`;
      const companion = companionDir(target);
      const images = await toolImages(companion, protectedRoots, target);
      await operations.rename(target, stagedPath);
      staged.push({ target, staged: stagedPath, companion, images });
    }
    await validate?.(new Map(staged.map(item => [item.target, item.staged])));
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const item of staged.reverse()) {
      try { await restore(item); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
    }
    if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "project deletion rollback failed");
    throw error;
  }
  const cleanupErrors: unknown[] = [];
  for (const item of staged) {
    try {
      await operations.rm(item.staged, { force: true });
    } catch (error) {
      cleanupErrors.push(error);
      try { await restore(item); } catch (restoreError) { cleanupErrors.push(restoreError); }
      continue;
    }
    try {
      await removeCompanionAndPrune(item.target, item.companion, protectedRoots, item.images);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "project deletion cleanup failed");
}
