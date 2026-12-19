import { withFileTransaction } from "@/lib/state/fileTransaction";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { importCollection } from "./importStore";
import fs from "node:fs";
import { stateDir, statePath } from "@/lib/configDir";
import { projectForCwd } from "@/lib/scanner/describe";
import { projectAliasKeys } from "@/lib/projects/aliases";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { waitForStateLock } from "@/lib/state/lockWait";

export type MemorySource = "delegatus" | "engines";
export type MemoryPhase = "importing" | "draining" | "active";
export interface MemorySourceFile {
  schemaVersion: 1;
  source: MemorySource;
  changedAt: string;
  importId?: string;
  phase?: MemoryPhase;
  importStartedAt?: string;
  flippedAt?: string;
  drainedAt?: string;
}

export interface ProjectMemoryTrial {
  project: string;
  source: MemorySourceFile;
  previous: MemorySourceFile | null;
  startedBy: "operator";
  undo?: { at: string; by: "operator"; restorePrior?: true };
  failed?: true;
}

export function validMemoryProject(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && value !== "*" && value.trim() === value && !Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

const trialDirectory = (root: string) => path.join(root, "memory-source-projects");
export const projectMemoryTrialPath = (root: string, project: string) => path.join(trialDirectory(root), createHash("sha256").update(project).digest("hex") + ".json");

type Cache = { mtimeMs: number; ino: number; size: number; value: unknown };
// Next's compiled entry points share a bounded file cache.
const host = globalThis as typeof globalThis & { __delegatusMemorySourceFiles?: Map<string, Cache> };
const MAX_BYTES = 8192;

function parse(value: unknown): MemorySourceFile | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== 1 || (row.source !== "delegatus" && row.source !== "engines")
    || typeof row.changedAt !== "string" || !Number.isFinite(Date.parse(row.changedAt))) return null;
  if (row.phase !== undefined && !["importing", "draining", "active"].includes(row.phase as string)) return null;
  if (row.source === "delegatus" && row.phase === undefined) return null;
  if (row.importId !== undefined && (typeof row.importId !== "string" || !row.importId || row.importId.length > 256)) return null;
  for (const key of ["importStartedAt", "flippedAt", "drainedAt"] as const) {
    if (row[key] !== undefined && (typeof row[key] !== "string" || !Number.isFinite(Date.parse(row[key])))) return null;
  }
  return {
    schemaVersion: 1, source: row.source, changedAt: row.changedAt,
    ...(row.phase !== undefined ? { phase: row.phase as MemoryPhase } : {}),
    ...(row.importId !== undefined ? { importId: row.importId as string } : {}),
    ...Object.fromEntries(["importStartedAt", "flippedAt", "drainedAt"].flatMap(key => row[key] === undefined ? [] : [[key, row[key]]])),
  };
}

/** Missing or malformed settings preserve the installation's existing output. */
export function readMemorySourceFile(project?: string | null): MemorySourceFile | null {
  return withViewerOperation("memory.source-read", () => {
    const trial = projectMemoryTrial(project);
    if (trial && !trial.undo && !trial.failed) return trial.source;
    if (trial?.undo?.restorePrior) return trial.previous;
    return parse(readSource(statePath("memory-source.json")));
  });
}

export function projectMemoryTrialOpen(project: string): boolean {
  const trial = projectMemoryTrial(project);
  return Boolean(trial && !trial.undo && !trial.failed);
}

function readSource(file: string): unknown {
  const cache = host.__delegatusMemorySourceFiles ??= new Map();
  let stat: fs.Stats;
  try { stat = fs.statSync(file); }
  catch { cache.delete(file); return null; }
  const cached = cache.get(file);
  if (cached?.ino === stat.ino && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value;
  let value: unknown = null;
  if (stat.isFile() && stat.size <= MAX_BYTES) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, "r");
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (bytes <= MAX_BYTES) value = JSON.parse(buffer.toString("utf8", 0, bytes));
    } catch { /* Unchosen. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  cache.delete(file);
  cache.set(file, { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, value });
  if (cache.size > 32) cache.delete(cache.keys().next().value!);
  return value;
}

function parseTrial(raw: unknown): ProjectMemoryTrial | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Partial<ProjectMemoryTrial>;
  const source = parse(row.source);
  const previous = parse(row.previous);
  if (!validMemoryProject(row.project) || row.startedBy !== "operator" || (row.previous !== null && previous?.source !== "engines") || source?.source !== "delegatus"
    || !source.importId || !source.importStartedAt) return null;
  if (row.undo && (row.undo.by !== "operator" || typeof row.undo.at !== "string" || !Number.isFinite(Date.parse(row.undo.at)))) return null;
  return { project: row.project, source, previous, startedBy: row.startedBy, ...(row.undo ? { undo: { ...row.undo } } : {}), ...(row.failed === true ? { failed: true } : {}) };
}

/** An explicit root is for the offline report, which takes canonical keys. */
export function projectMemoryTrial(project?: string | null, root?: string): ProjectMemoryTrial | null {
  if (!validMemoryProject(project)) return null;
  const directory = root ?? stateDir();
  if (!fs.existsSync(trialDirectory(directory))) return null;
  for (const key of root ? [project] : projectAliasKeys(project)) {
    const row = parseTrial(readSource(projectMemoryTrialPath(directory, key)));
    if (row?.project === key) return row;
  }
  return null;
}

export async function* activeProjectMemoryTrials(root: string) {
  const directory = await fs.promises.opendir(trialDirectory(root)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!directory) return;
  for await (const entry of directory) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const file = path.join(trialDirectory(root), entry.name);
    const row = parseTrial(readSource(file));
    if (row && !row.undo && !row.failed && projectMemoryTrialPath(root, row.project) === file) yield row;
  }
}

function writeTrial(trial: ProjectMemoryTrial) {
  const file = projectMemoryTrialPath(stateDir(), trial.project);
  writeJsonDurably(file, trial);
  host.__delegatusMemorySourceFiles?.delete(file);
}

export function memorySource(project?: string | null): { choice: MemorySource | null; phase: MemoryPhase | null } {
  const row = readMemorySourceFile(project);
  return { choice: row?.source ?? null, phase: row?.phase ?? null };
}

export function memoryLaunchProject(project?: string | null, cwd?: string): string | null {
  return project ?? (cwd ? projectForCwd(cwd) : null);
}

export function engineMemoryOff({ cleanMemory = false, project, cwd }: { cleanMemory?: boolean; project?: string | null; cwd?: string } = {}): boolean {
  if (cleanMemory) return true;
  const { choice, phase } = memorySource(memoryLaunchProject(project, cwd));
  return choice === "delegatus" && (phase === "draining" || phase === "active");
}

/** The route supplies async state admission; this bounded write never reads an engine home. */
export function setMemorySource(source: MemorySource, now = new Date().toISOString(), precondition?: () => "no_orchestrator" | null): "first_choice_delegatus" | "no_orchestrator" | null {
  const current = readMemorySourceFile();
  if (current?.source === source) return null;
  if (source === "engines" && !current) return "first_choice_delegatus";
  if (source === "delegatus") {
    /* The import runs as an agent's work: with no place for it the choice would sit "importing" for good. */
    const refusal = precondition?.() ?? null;
    if (refusal) return refusal;
    const id = `import_${randomUUID()}`;
    importCollection(true)!.boundedPatch(2, tx => tx.put({ kind: "import", id, state: "copying", at: now, previous: current,
      backup: statePath(path.join("backups", "engine-memory", id)), files: 0, candidates: 0, parts: 0 }));
    writeSource({ schemaVersion: 1, source, phase: "importing", changedAt: now, importId: id, importStartedAt: now });
  } else writeSource({ ...current!, source, changedAt: now });
  return null;
}
function writeSource(row: MemorySourceFile) {
  withViewerOperation("memory.source-write", () => writeJsonDurably(statePath("memory-source.json"), row));
  host.__delegatusMemorySourceFiles?.delete(statePath("memory-source.json"));
}
/** A held lock is a hard link to its holder's ticket in the queue directory,
 * so it has two links while held. Any other link is refused. */
function heldByQueuedTicket(lock: fs.Stats, queue: string): boolean {
  try {
    return fs.readdirSync(queue).some(name => {
      if (!name.endsWith(".json")) return false;
      const ticket = fs.lstatSync(path.join(queue, name));
      return ticket.isFile() && ticket.ino === lock.ino && ticket.dev === lock.dev;
    });
  } catch { return false; }
}
function sourceTransaction<T>(operation: () => T | Promise<T>) {
  const file = statePath("memory-source.json");
  for (const [target, directory] of [[`${file}.write-locks`, true], [`${file}.write-lock`, false]] as const) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(target); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    const linked = !directory && stat.isFile() && (stat.nlink === 1 || (stat.nlink === 2 && heldByQueuedTicket(stat, `${file}.write-locks`)));
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !linked)) throw Error("memory source lock unavailable");
  }
  return withFileTransaction(file, "memory source busy", operation);
}
export async function selectMemorySource(source: MemorySource, now = new Date().toISOString(), precondition?: () => "no_orchestrator" | null) {
  return withViewerOperation("memory.source-write", () => sourceTransaction(() => waitForStateLock("memory.source.select", () => setMemorySource(source, now, precondition))));
}

export async function selectProjectMemorySource(project: string, undoImportId: string | null, hasSeat: () => boolean, now = new Date().toISOString()) {
  return sourceTransaction(() => waitForStateLock("memory.source.select", () => {
    const trial = projectMemoryTrial(project);
    if (undoImportId) {
      if (trial?.source.importId !== undoImportId || trial.failed) return "trial_changed";
      if (trial.undo) return null;
      const restorePrior = readMemorySourceFile()?.source !== (trial.previous?.source ?? undefined);
      writeTrial({ ...trial, undo: { at: now, by: "operator", ...(restorePrior ? { restorePrior: true } : {}) } });
      return null;
    }
    if (trial && !trial.undo && !trial.failed) return null;
    const previous = readMemorySourceFile();
    if (previous?.source === "delegatus") return "already_delegatus";
    if (!hasSeat()) return "no_orchestrator";
    const id = `import_${randomUUID()}`;
    const source: MemorySourceFile = { schemaVersion: 1, source: "delegatus", phase: "importing", changedAt: now, importId: id, importStartedAt: now };
    importCollection(true)!.boundedPatch(2, tx => tx.put({ kind: "import", id, project, state: "copying", at: now,
      previous, backup: statePath("backups", "engine-memory", id), files: 0, candidates: 0, parts: 0 }));
    writeTrial({ project: trial?.project ?? project, source, previous, startedBy: "operator" });
    return null;
  }));
}

export async function advanceMemorySource(importId: string, phase: "draining" | "active", at?: string, guard: () => boolean = () => true, project?: string) {
  return sourceTransaction(() => waitForStateLock("memory.import.flip", () => {
    const trial = projectMemoryTrial(project);
    const current = project ? trial && !trial.undo && !trial.failed ? trial.source : null : readMemorySourceFile();
    const expected = phase === "draining" ? "importing" : "draining";
    if (!guard() || current?.source !== "delegatus" || current.importId !== importId || current.phase !== expected) return false;
    at ??= new Date().toISOString();
    const next = { ...current, phase, ...(phase === "draining" ? { flippedAt: at } : { drainedAt: at }) };
    if (trial) writeTrial({ ...trial, source: next });
    else writeSource(next);
    return true;
  }));
}

/** Restore only while this import still owns the importing choice. UI choices
 * already have a lock queue. Legacy preflight recovery creates no sidecars. */
export async function restoreMemorySourceAfterImport(importId: string, previous: MemorySourceFile | null, project?: string): Promise<void> {
  const restore = () => waitForStateLock("memory.import.restore", () => withViewerOperation("memory.source-write", () => {
    if (project) {
      const trial = projectMemoryTrial(project);
      if (trial && !trial.undo && !trial.failed && trial.source.phase === "importing" && trial.source.importId === importId) writeTrial({ ...trial, failed: true });
      return;
    }
    const current = readMemorySourceFile();
    if (current?.source !== "delegatus" || current.phase !== "importing" || current.importId !== importId) return;
    if (previous) writeJsonDurably(statePath("memory-source.json"), previous);
    else fs.unlinkSync(statePath("memory-source.json"));
    host.__delegatusMemorySourceFiles?.delete(statePath("memory-source.json"));
  }));
  let queued = false;
  try { fs.lstatSync(statePath("memory-source.json.write-locks")); queued = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (queued) await sourceTransaction(restore); else await restore();
}
