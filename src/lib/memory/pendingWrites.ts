import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { sharedStateReadonlyDatabase, type StateCommitFence } from "@/lib/state/sqliteStateStore";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { FileTransactionBusyError, withFileTransactionSync } from "@/lib/state/fileTransaction";
import { writeJsonDurably } from "@/lib/state/durableJson";
import type { LessonRequestRow } from "./roleTypes";

/** A peer can own the SQLite writer for the entire admission deadline.
 * Keep the obligation outside that lock until its normal row is durable.
 * No rule, explanation, user text or proposed edit belongs in this journal. */
type StageKey = Pick<LessonRequestRow, "pipelineId" | "stageId" | "attempt">;
type PendingStage = StageKey & Pick<LessonRequestRow, "project" | "roleId" | "conversationId" | "at" | "taskId">;

const digest = (fields: unknown) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const stageDir = () => statePath("role-memory", "pending-lessons");
const stageFile = (key: StageKey) => path.join(stageDir(), digest([key.pipelineId, key.stageId, key.attempt]) + ".json");
const passDir = (pass: string) => statePath("role-memory", "pending-edits", digest(pass));

function read(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

function names(dir: string): string[] {
  try { return fs.readdirSync(dir).filter(file => /^[a-f0-9]{64}\.json$/.test(file)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

// After a commit the database wins even if the process exits before unlink.
function remove(file: string) {
  try { fs.unlinkSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[role-memory] committed intent cleanup deferred");
  }
}

/** Write the identity before the stage verdict commits. A process can
 * exit on either side of COMMIT. Only a matching, persisted agent report
 * makes this provisional record visible. A failed commit grants no right. */
export function lessonCommitFence(input: PendingStage): StateCommitFence {
  return commit => {
    rememberLesson(input, true);
    commit();
  };
}

function acceptedReport(key: PendingStage): boolean {
  const file = statePath("state.sqlite");
  if (!databaseFileIdentity(file)) return false;
  // Seek one lane in either store. Expand only that lane's attempts,
  // including a later report by the same conversation on the same attempt.
  return !!sharedStateReadonlyDatabase(file).query<{ found: number }, [string, string, number, string, string | null]>(`
    SELECT 1 AS found FROM state_rows p
    CROSS JOIN json_each(p.value_json, '$.runs') r
    CROSS JOIN json_each(r.value, '$.attempts') a
    WHERE p.collection IN ('pipelines','pipelines_archive') AND p.row_key=?1
      AND json_extract(r.value,'$.stageId')=?2 AND json_extract(a.value,'$.n')=?3
      AND json_extract(a.value,'$.historical') IS NOT 1
      AND json_extract(a.value,'$.conversationId')=?4
      AND json_extract(a.value,'$.effectiveRole.roleId') IS ?5
      AND json_extract(a.value,'$.report.actor.kind')='agent'
      AND json_extract(a.value,'$.report.actor.conversationId')=?4
      AND json_type(a.value,'$.report.at')='text' LIMIT 1`)
    .get(key.pipelineId, key.stageId, key.attempt, key.conversationId, key.roleId);
}

type PendingRecord = PendingStage & { requiresReport?: true };
export function rememberLesson(input: PendingStage, requiresReport = false): void {
  const file = stageFile(input);
  const prior = read(file) as PendingRecord | null;
  // A retry of the first report can replace a provisional marker left by
  // an interrupted transaction. A subsequent report never creates a second.
  if (prior && !(requiresReport && prior.requiresReport)) {
    if (prior.conversationId !== input.conversationId || prior.project !== input.project
      || prior.roleId !== input.roleId || stageFile(prior) !== file) throw Error("pending lesson identity changed");
    return;
  }
  const { pipelineId, stageId, attempt, project, roleId, conversationId, at, taskId } = input;
  writeJsonDurably(file, { pipelineId, stageId, attempt, project, roleId, conversationId, at, taskId, ...(requiresReport ? { requiresReport: true } : {}) });
}

export function finishLesson(key: StageKey): void { remove(stageFile(key)); }

function stageRow(file: string): LessonRequestRow | null {
  const value = read(file) as PendingRecord | null;
  if (!value) return null;
  const { pipelineId, stageId, attempt, project, roleId, conversationId, at, taskId } = value;
  if (stageFile(value) !== file || typeof project !== "string" || typeof conversationId !== "string"
    || typeof pipelineId !== "string" || typeof stageId !== "string" || !Number.isSafeInteger(attempt) || attempt < 1
    || typeof at !== "string" || !Number.isFinite(Date.parse(at))) throw Error("invalid pending lesson");
  if (value.requiresReport && !acceptedReport(value)) return null;
  return { kind: "request", pipelineId, stageId, attempt, project, roleId, conversationId, at,
    ...(taskId ? { taskId } : {}), ruleIds: [], none: null };
}

export function pendingLesson(key: StageKey): LessonRequestRow | null { return stageRow(stageFile(key)); }
export function* pendingLessons() {
  const dir = stageDir();
  for (const name of names(dir)) {
    const row = stageRow(path.join(dir, name));
    if (row) yield row;
  }
}

// SQLite cannot coordinate a journal write that must happen even when its
// writer is busy. Serialize the short file admission and the final pass commit
// on the same cross-process lock. Other passes and ordinary reads stay free.
const editing = new Set<string>();
export function withEditFence<T>(pass: string, run: () => T): T {
  const lock = statePath("role-memory", "edit-fences", digest(pass));
  const busy = "curator edit admission is settling";
  if (editing.has(lock)) throw new FileTransactionBusyError(busy);
  return withFileTransactionSync(lock, busy, () => {
    editing.add(lock);
    try { return run(); } finally { editing.delete(lock); }
  });
}

/** Recheck the durable pass while settlement is excluded. Release the fence
 * before attempting the SQLite intent write. The journal now represents it. */
export function rememberEdit(pass: string, request: string, revisions: Record<string, number>, admit: () => boolean = () => true) {
  return withEditFence(pass, () => {
    if (!admit()) return;
    const file = path.join(passDir(pass), digest(request) + ".json");
    if (!read(file)) writeJsonDurably(file, { pass, revisions });
    return () => remove(file);
  });
}

export function pendingEdits(pass: string): Record<string, number> {
  const dir = passDir(pass), result: Record<string, number> = {};
  for (const name of names(dir)) {
    const row = read(path.join(dir, name)) as { pass: string; revisions: Record<string, number> } | null;
    if (!row) continue;
    if (row.pass !== pass) throw Error("pending edit belongs to another pass");
    for (const [scope, revision] of Object.entries(row.revisions)) {
      if (!Number.isSafeInteger(revision) || revision < 0) throw Error("invalid pending revision");
      result[scope] = Math.max(result[scope] ?? 0, revision);
    }
  }
  return result;
}

export function finishEdits(pass: string) {
  const dir = passDir(pass);
  try {
    for (const name of names(dir)) remove(path.join(dir, name));
    fs.rmdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[role-memory] settled edit journal cleanup deferred");
  }
}
