import fs from "node:fs";
import path from "node:path";

import type { Database as BunDatabase } from "bun:sqlite";

import { statePath } from "@/lib/configDir";
import { isRelayConversationDir } from "@/lib/externalRelay/conversationPrivacy";
import { UNRESOLVED_PROJECT } from "@/lib/projects/identity";
import { isClaudeWorkflowBookkeeping } from "@/lib/scanner/claudeNative";
import type { RootKey } from "@/lib/types";
import { indexTranscriptAnalytics, transcriptAnalyticsPath } from "./transcriptAnalytics";
import { indexTranscriptSources, type TranscriptIndexSource } from "./transcriptSearch";

/**
 * Backfill of every Claude and Codex transcript original into the message
 * search index and the tool-call analytics store, run before originals are
 * moved off disk. Each file commits on its own in both stores, so a rerun
 * resumes where an interrupted one stopped and repeats nothing it finished.
 */
export interface TranscriptOriginal {
  path: string;
  engine: "claude" | "codex";
  root: string;
  rootName: RootKey;
  size: number;
  /** In the scanner's own representation (seconds × 1000), so the Viewer's
      next pass sees the same identity and does not re-read the file. */
  mtimeMs: number;
  stat: fs.Stats;
}

export interface TranscriptRoots {
  claude: readonly string[];
  codex: readonly string[];
}

export interface EngineCoverage {
  engine: "claude" | "codex";
  originalsSeen: number;
  bytesSeen: number;
  /** Originals the message index holds at their current size. */
  messagesIndexed: number;
  /** Originals the analytics store read through at their current size. */
  analyticsIndexed: number;
  /** Indexed transcripts whose original is no longer on disk. */
  archivedInIndex: number;
}

export interface BackfillReport {
  coverage: EngineCoverage[];
  failures: Array<{ path: string; store: "messages" | "analytics"; error: string }>;
}

function sqliteDatabase(): typeof import("bun:sqlite").Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("Transcript backfill requires the Bun runtime");
  return sqlite.Database;
}

/** The roots the scanner walks for each engine, with Codex's own
    `archived_sessions` beside every sessions root. */
export async function defaultTranscriptRoots(): Promise<TranscriptRoots> {
  const { claudeProjectRoots } = await import("@/lib/accounts/claude");
  const { codexSessionRoots } = await import("@/lib/accounts/codex");
  const codex = codexSessionRoots().flatMap((root) => [root, path.join(path.dirname(root), "archived_sessions")]);
  return { claude: [...new Set(claudeProjectRoots())], codex: [...new Set(codex)] };
}

async function walk(root: string, visit: (pathname: string, relative: string) => Promise<void>): Promise<void> {
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const pathname = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".git") || entry.name === "tool-results" || isRelayConversationDir(entry.name)) continue;
        pending.push(pathname);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        await visit(pathname, path.relative(root, pathname));
      }
    }
  }
}

/** Every Claude and Codex `.jsonl` original under the given roots, in a
    stable order, each path once. */
export async function listTranscriptOriginals(roots: TranscriptRoots): Promise<TranscriptOriginal[]> {
  const found = new Map<string, TranscriptOriginal>();
  const realRoots = new Set<string>();
  for (const [engine, list, rootName] of [["claude", roots.claude, "claude-projects"], ["codex", roots.codex, "codex-sessions"]] as const) {
    for (const root of list) {
      let real: string;
      try { real = fs.realpathSync(root); } catch { continue; }
      if (realRoots.has(real)) continue;
      realRoots.add(real);
      await walk(root, async (pathname, relative) => {
        if (engine === "claude" && isClaudeWorkflowBookkeeping(relative)) return;
        let stat: fs.Stats;
        try { stat = await fs.promises.stat(pathname); } catch { return; }
        if (!stat.size || found.has(pathname)) return;
        found.set(pathname, { path: pathname, engine, root, rootName, size: stat.size, mtimeMs: (stat.mtimeMs / 1000) * 1_000, stat });
      });
    }
  }
  return [...found.values()].sort((left, right) => left.path.localeCompare(right.path));
}

function readOnly(filename: string): BunDatabase | null {
  if (!fs.existsSync(filename)) return null;
  const Database = sqliteDatabase();
  const db = new Database(filename, { readonly: true, strict: true });
  db.exec("PRAGMA busy_timeout = 1000; PRAGMA query_only = ON;");
  return db;
}

/** Per-engine coverage of both stores over these originals. Read-only. */
export function transcriptBackfillCoverage(originals: readonly TranscriptOriginal[]): EngineCoverage[] {
  const messages = readOnly(statePath("transcript-search.sqlite"));
  const analytics = readOnly(transcriptAnalyticsPath());
  try {
    const indexed = new Map<string, { size: number; engine: string }>();
    const archived = new Map<string, number>();
    if (messages) {
      for (const row of messages.query<{ path: string; size: number; engine: string }, []>("SELECT path, size, engine FROM transcript_files").all()) {
        indexed.set(row.path, { size: row.size, engine: row.engine });
      }
      const hasArchive = messages.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'transcript_archive'").get();
      if (hasArchive) {
        for (const row of messages.query<{ engine: string; n: number }, []>(
          "SELECT f.engine AS engine, COUNT(*) AS n FROM transcript_archive a JOIN transcript_files f ON f.path = a.path GROUP BY f.engine",
        ).all()) archived.set(row.engine, row.n);
      }
    }
    const read = new Map<string, number>();
    if (analytics) {
      for (const row of analytics.query<{ path: string; file_size: number }, []>("SELECT path, file_size FROM analytics_files").all()) {
        read.set(row.path, row.file_size);
      }
    }
    return (["claude", "codex"] as const).map((engine) => {
      const mine = originals.filter((original) => original.engine === engine);
      return {
        engine,
        originalsSeen: mine.length,
        bytesSeen: mine.reduce((sum, original) => sum + original.size, 0),
        messagesIndexed: mine.filter((original) => indexed.get(original.path)?.size === original.size).length,
        analyticsIndexed: mine.filter((original) => read.get(original.path) === original.size).length,
        archivedInIndex: archived.get(engine) ?? 0,
      };
    });
  } finally {
    messages?.close();
    analytics?.close();
  }
}

/** Projects the message index already recorded, so a backfill never moves a
    conversation to another project than the scanner put it in. */
function knownProjects(): Map<string, string> {
  const db = readOnly(statePath("transcript-search.sqlite"));
  if (!db) return new Map();
  try {
    return new Map(db.query<{ path: string; project: string }, []>("SELECT path, project FROM transcript_files").all()
      .map((row) => [row.path, row.project]));
  } finally {
    db.close();
  }
}

export type ProjectResolver = (original: TranscriptOriginal) => string;

/** The scanner's own attribution for a transcript the index has not seen. */
export async function scannerProjectResolver(): Promise<ProjectResolver> {
  const { describe } = await import("@/lib/scanner/describe");
  const { projectResolutionStateKey } = await import("@/lib/scanner/projectState");
  const stateKey = projectResolutionStateKey();
  return (original) => {
    try {
      return describe(original.rootName, original.root, original.path, original.stat, stateKey).project;
    } catch {
      return UNRESOLVED_PROJECT;
    }
  };
}

export interface BackfillOptions {
  roots: TranscriptRoots;
  engines?: ReadonlySet<"claude" | "codex">;
  /** Files handed to each indexing call. */
  batchSize?: number;
  resolveProject?: ProjectResolver;
  onProgress?: (progress: { done: number; total: number; path: string }) => void;
}

export async function backfillTranscripts(options: BackfillOptions): Promise<BackfillReport> {
  const all = await listTranscriptOriginals(options.roots);
  const originals = options.engines ? all.filter((original) => options.engines!.has(original.engine)) : all;
  const projects = knownProjects();
  const resolve = options.resolveProject ?? await scannerProjectResolver();
  const failures: BackfillReport["failures"] = [];
  const batchSize = Math.max(1, options.batchSize ?? 64);
  for (let start = 0; start < originals.length; start += batchSize) {
    const batch = originals.slice(start, start + batchSize);
    const sources: TranscriptIndexSource[] = batch.map((original) => ({
      path: original.path,
      project: projects.get(original.path) ?? resolve(original),
      engine: original.engine,
      size: original.size,
      mtimeMs: original.mtimeMs,
    }));
    const messages = await indexTranscriptSources(sources);
    for (const failure of messages.failures) failures.push({ ...failure, store: "messages" });
    // Analytics after the message rows of the batch committed.
    const analytics = await indexTranscriptAnalytics(sources);
    for (const failure of analytics.failures) failures.push({ ...failure, store: "analytics" });
    options.onProgress?.({ done: Math.min(originals.length, start + batch.length), total: originals.length, path: batch.at(-1)!.path });
  }
  return { coverage: transcriptBackfillCoverage(await listTranscriptOriginals(options.roots)).filter((row) => !options.engines || options.engines.has(row.engine)), failures };
}
