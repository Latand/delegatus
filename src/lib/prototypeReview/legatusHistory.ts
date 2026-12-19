import { redactMediaText } from "@/lib/externalRelay/mediaPrivacy";
import { issueReportOptionDigest, ISSUE_REPORT_QUESTION_ID } from "@/lib/issueReports/approvalForm";
import { redactMonitorText } from "@/lib/monitor/redact";
import { canonicalProject } from "@/lib/projects/aliases";
import { decodeCodexStructuredUserText } from "@/lib/runtime/codexStructuredUserText";
import { normalizeSessionLine, type SessionRecord } from "@/lib/session/reader";
import { loadPrototypeTask } from "@/lib/tasks/store";
import { legatusReviewTask } from "./legatusDecisions";
import { legatusFormPreview, LEGATUS_SHORTENED_FORM } from "./legatusFormPreview";
import { findSeatRound } from "./seatRounds";

export type LegatusHistoryProjection = (text: string, role: SessionRecord["role"]) => string;

function legatusHistoryForm(reviewId: string, knownTask?: string) {
  const seat = findSeatRound(reviewId);
  if (seat) return knownTask || !seat.project ? null : { round: seat, project: canonicalProject(seat.project) };
  const id = knownTask ?? legatusReviewTask(reviewId);
  const task = id ? loadPrototypeTask(id) : null;
  const round = task?.prototypeReviews?.find(round => round.id === reviewId && round.taskId === id);
  const project = task?.project && canonicalProject(task.project);
  return round && project && round.project && canonicalProject(round.project) === project ? { round, project } : null;
}

export function legatusHistoryFormProject(reviewId: string, knownTask?: string): string | null {
  return legatusHistoryForm(reviewId, knownTask)?.project ?? null;
}

export function legatusHistoryFormEvidence(reviewId: string, taskId?: string) {
  const form = legatusHistoryForm(reviewId, taskId);
  const questions = form?.round.questions;
  if (!form || !questions?.length) return null;
  const question = questions[0];
  const reportDigest = form.round.taskId === null && question?.id === ISSUE_REPORT_QUESTION_ID
    ? issueReportOptionDigest(question.options[0]?.label) : undefined;
  return { project: form.project, taskId: form.round.taskId, preview: redactMonitorText(legatusFormPreview(questions)), reportDigest };
}

/** A user role and the wake header both identify a format. Only an agenda
 * item corroborated by the stored source form can contribute visible text. */
export function legatusHistoryText(text: string, role: SessionRecord["role"], transcriptProject: string,
  allowedForm: (reviewId: string, taskId?: string) => ReturnType<typeof legatusHistoryFormEvidence>): string {
  if (role !== "user") return "";
  const [header, ...lines] = decodeCodexStructuredUserText(text.trim()).text.split(/\r?\n/);
  const heading = `Seat tick — ${transcriptProject}`;
  if (header !== `${heading}.` && !header?.startsWith(`${heading}; `)) return "";

  const agenda: string[] = [];
  for (const line of lines) {
    const item = /^- \[agenda\] (pr_[a-f0-9]{32}) — (.+)$/.exec(line);
    if (!item) continue;
    const reviewId = item[1]!, label = item[2]!;
    const ordinary = /^Form in ([^\s,]+)(?:, task ([^\s,]+))?(?: — (.+))?$/.exec(label);
    const report = /^Delegatus issue report ([a-f0-9]{64}) in (\S+)$/.exec(label);
    if (!ordinary && !report && label !== LEGATUS_SHORTENED_FORM) continue;
    const form = allowedForm(reviewId, ordinary?.[2]);
    if (!form) continue;

    if (ordinary) {
      if (canonicalProject(ordinary[1]!) !== form.project || (ordinary[2] ?? null) !== form.taskId) continue;
      const preview = ordinary[3];
      if (preview !== undefined && preview !== form.preview && preview !== redactMediaText(form.preview)) continue;
    } else if (report && (canonicalProject(report[2]!) !== form.project || report[1] !== form.reportDigest)) continue;
    agenda.push(line);
  }
  return agenda.length ? redactMediaText([`${heading}.`, "", "Items:", ...agenda].join("\n"))
    .replace(/\/api\/prototype-reviews\/media\?[^\s"<>\\]+/g, "[form media]") : "";
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Emit only known user envelopes and their projected text. Native metadata,
 * attachments and sibling payload fields have no form source proof. */
export function legatusHistoryTailLine(line: string, project: LegatusHistoryProjection): string {
  let record;
  try { record = object(JSON.parse(line)); }
  catch { return ""; }
  if (!record) return "";
  const { type } = record;
  const payload = object(record.payload);
  const nested = object(payload?.item);
  const item = nested ?? payload;
  const claudeUser = type === "user" && object(record.message)?.role === "user";
  const codexEvent = type === "event_msg" && payload?.type === "user_message";
  const codexItemEvent = type === "event_msg" && payload?.type === "item_completed" && nested?.type === "userMessage";
  const codexResponse = type === "response_item" && (item?.type === "user_message" || item?.type === "userMessage"
    || item?.type === "message" && item.role === "user");
  if (!claudeUser && !codexEvent && !codexItemEvent && !codexResponse) return "";

  const [normalized] = normalizeSessionLine(claudeUser ? "claude" : "codex", codexResponse && nested ? { ...record, payload: nested } : record);
  if (normalized?.record.kind !== "message" || normalized.record.role !== "user") return "";
  const visible = project(normalized.record.text, "user");
  if (!visible) return "";
  const time = normalized.record.ts ? Date.parse(normalized.record.ts) : NaN;
  const header = { type, ...(Number.isFinite(time) ? { timestamp: new Date(time).toISOString() } : {}) };
  if (claudeUser) return JSON.stringify({ ...header, message: { role: "user", content: [{ type: "text", text: visible }] } });
  if (codexEvent) return JSON.stringify({ ...header, payload: { type: "user_message", message: visible } });
  const response = item?.type === "user_message" ? { type: item.type, message: visible }
    : { type: item?.type, ...(item?.type === "message" ? { role: "user" } : {}), content: [{ type: "input_text", text: visible }] };
  return JSON.stringify({ ...header, payload: nested ? { ...(codexItemEvent ? { type: "item_completed" } : {}), item: response } : response });
}
