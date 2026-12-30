import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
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

export function rememberLesson(input: PendingStage): void {
  const file = stageFile(input);
  const prior = read(file) as PendingStage | null;
  if (prior) {
    if (prior.conversationId !== input.conversationId || prior.project !== input.project
      || prior.roleId !== input.roleId || stageFile(prior) !== file) throw Error("pending lesson identity changed");
    return;
  }
  const { pipelineId, stageId, attempt, project, roleId, conversationId, at, taskId } = input;
  writeJsonDurably(file, { pipelineId, stageId, attempt, project, roleId, conversationId, at, taskId });
}

export function finishLesson(key: StageKey): void { remove(stageFile(key)); }

function stageRow(file: string): LessonRequestRow | null {
  const value = read(file) as PendingStage | null;
  if (!value) return null;
  const { pipelineId, stageId, attempt, project, roleId, conversationId, at, taskId } = value;
  if (stageFile(value) !== file || typeof project !== "string" || typeof conversationId !== "string"
    || typeof pipelineId !== "string" || typeof stageId !== "string" || !Number.isSafeInteger(attempt) || attempt < 1
    || typeof at !== "string" || !Number.isFinite(Date.parse(at))) throw Error("invalid pending lesson");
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

/** One file per operation. Concurrent scopes cannot overwrite one another.
 * Replaying an already committed request must not mark its scope open. */
export function rememberEdit(pass: string, request: string, revisions: Record<string, number>): () => void {
  const file = path.join(passDir(pass), digest(request) + ".json");
  if (!read(file)) writeJsonDurably(file, { pass, revisions });
  return () => remove(file);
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
