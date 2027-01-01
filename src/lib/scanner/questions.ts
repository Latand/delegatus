import type { FileEntry, PendingQuestion, PendingQuestionItem, PendingQuestionOption } from "../types";
import { claudeUserText, isClaudeInterruptSentinelText, isClaudeTurnWindowMeta } from "../claudeProtocolUser";
import { tailRecords, tailRecordsResult } from "./activity";
import { globalCache } from "./caches";
import { recordValue, recordsValue, stringValue } from "./json";

export type PendingQuestionDraft = Omit<PendingQuestion, "pid">;

export const QUESTION_CACHE_NAME = "questions-v5";
for (const legacyName of ["questions", "questions-v2", "questions-v3", "questions-v4"]) {
  globalCache<unknown>(legacyName).clear();
}
const questionCache = globalCache<[number, number, PendingQuestionDraft | null]>(QUESTION_CACHE_NAME);
const SYSTEM_REMINDER_RE = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi;

function timestampOf(obj: Record<string, unknown>): string {
  return stringValue(obj.timestamp) ?? stringValue(obj.created_at) ?? new Date().toISOString();
}

function normalizeOption(obj: Record<string, unknown>): PendingQuestionOption | null {
  const raw = stringValue(obj.label)?.trim();
  if (!raw) return null;
  const label = raw.replace(/\s*\(Recommended\)\s*$/i, "").trim();
  return {
    label: label || raw,
    description: stringValue(obj.description)?.trim() ?? "",
    recommended: /\(Recommended\)\s*$/i.test(raw),
  };
}

function normalizeQuestion(obj: Record<string, unknown>): PendingQuestionItem | null {
  const question = stringValue(obj.question)?.trim();
  if (!question) return null;
  const options = recordsValue(obj.options).map(normalizeOption).filter((item): item is PendingQuestionOption => item !== null);
  options.sort((a, b) => Number(b.recommended) - Number(a.recommended));
  return {
    question,
    header: stringValue(obj.header)?.trim() ?? "Question",
    multiSelect: obj.multiSelect === true,
    options,
  };
}

function toolResultId(obj: Record<string, unknown>): string | null {
  const direct = stringValue(obj.tool_use_id);
  if (direct) return direct;
  const content = recordsValue(recordValue(obj.message)?.content);
  for (const block of content) {
    const id = stringValue(block.tool_use_id);
    if (block.type === "tool_result" && id) return id;
  }
  return null;
}

function toolResultText(obj: Record<string, unknown>, toolUseId: string): string | null {
  const direct = stringValue(obj.tool_use_id);
  if (direct === toolUseId) {
    const content = obj.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((item) => (typeof item === "string" ? item : stringValue(recordValue(item)?.text) ?? "")).filter(Boolean).join("\n");
    return JSON.stringify(obj);
  }
  const content = recordsValue(recordValue(obj.message)?.content);
  for (const block of content) {
    if (block.type !== "tool_result" || stringValue(block.tool_use_id) !== toolUseId) continue;
    const value = block.content;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : stringValue(recordValue(item)?.text) ?? "")).filter(Boolean).join("\n");
    return JSON.stringify(block);
  }
  return null;
}

function assistantToolUse(obj: Record<string, unknown>): { id: string; name: string; input: Record<string, unknown> } | null {
  if (obj.type !== "assistant") return null;
  for (const block of recordsValue(recordValue(obj.message)?.content)) {
    if (block.type !== "tool_use") continue;
    const id = stringValue(block.id);
    const name = stringValue(block.name);
    const input = recordValue(block.input) ?? {};
    if (id && (name === "AskUserQuestion" || name === "ExitPlanMode")) return { id, name, input };
  }
  return null;
}

function isGenuineUserMessage(obj: Record<string, unknown>): boolean {
  if (obj.type !== "user" || obj.isSidechain === true || obj.isCompactSummary === true || isClaudeTurnWindowMeta(obj)) return false;
  const content = recordValue(obj.message)?.content;
  const text = claudeUserText(content).trim();
  if (text) {
    const withoutReminders = text.replace(SYSTEM_REMINDER_RE, "").trim();
    return Boolean(withoutReminders) && !isClaudeInterruptSentinelText(withoutReminders);
  }
  return recordsValue(content).some((block) => block.type !== "tool_result" && block.type !== "text");
}

export function recordedToolResult(pathname: string, size: number, mtimeMs: number, toolUseId: string): string | null {
  for (const obj of tailRecords(pathname, size, mtimeMs).reverse()) {
    const text = toolResultText(obj, toolUseId);
    if (text !== null) return text.trim() || "answer is recorded in the transcript";
  }
  return null;
}

/** What a tail says about a question waiting on the operator, whoever hosts it. */
export interface QuestionReading {
  draft: PendingQuestionDraft | null;
  /** The records themselves settle it: the question is in them, or something in
      them rules out one before the window. */
  proven: boolean;
}

/** Claude starts another message only once every tool call of the one before
    has its result, so a second main-thread message in the window rules out an
    unanswered call before it. */
function readQuestion(records: Record<string, unknown>[], pathname: string): QuestionReading {
  const answered = new Set<string>();
  const messages = new Set<string>();
  const absent = { draft: null, proven: true };
  for (const obj of records.reverse()) {
    if (isGenuineUserMessage(obj)) return absent;
    const result = toolResultId(obj);
    if (result) {
      answered.add(result);
      continue;
    }
    const message = obj.type === "assistant" && obj.isSidechain !== true ? stringValue(recordValue(obj.message)?.id) : null;
    if (message) messages.add(message);
    const use = assistantToolUse(obj);
    if (!use) continue;
    if (answered.has(use.id)) return absent;
    const asked = { toolUseId: use.id, transcriptPath: pathname, askedAt: timestampOf(obj) };
    if (use.name === "AskUserQuestion") {
      const questions = recordsValue(use.input.questions).map(normalizeQuestion).filter((item): item is PendingQuestionItem => item !== null);
      return questions.length ? { draft: { kind: "question", ...asked, questions }, proven: true } : absent;
    }
    const plan = stringValue(use.input.plan)?.trim();
    return plan ? { draft: { kind: "plan", ...asked, plan }, proven: true } : absent;
  }
  return { draft: null, proven: messages.size > 1 };
}

/** The question a transcript tail leaves open, and whether the tail settles it. */
export function questionReadingFor(entry: FileEntry): QuestionReading & { complete: boolean } {
  const tail = tailRecordsResult(entry.path, entry.size, entry.mtime * 1000);
  if (entry.root !== "claude-projects" || !entry.path.endsWith(".jsonl")) return { draft: null, proven: tail.complete, complete: tail.complete };
  const reading = readQuestion(tail.records, entry.path);
  return { ...reading, proven: tail.complete && (reading.proven || !tail.prefixTruncated), complete: tail.complete };
}

/** A question stays open only while a live process waits on it. */
export function hostedQuestion(entry: FileEntry, draft: PendingQuestionDraft | null): PendingQuestion | null {
  return draft && entry.proc === "running" && entry.pid !== null ? { ...draft, pid: entry.pid } : null;
}

export function pendingQuestionFor(entry: FileEntry): PendingQuestion | null {
  if (entry.root !== "claude-projects" || !entry.path.endsWith(".jsonl")) return null;
  const mtimeMs = entry.mtime * 1000;
  const cached = questionCache.get(entry.path);
  let draft = cached?.[0] === entry.size && cached[1] === mtimeMs ? cached[2] : undefined;
  if (draft === undefined) {
    const reading = questionReadingFor(entry);
    draft = reading.draft;
    if (reading.complete) questionCache.set(entry.path, [entry.size, mtimeMs, draft]);
  }
  return hostedQuestion(entry, draft);
}
