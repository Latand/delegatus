import { canonicalProject } from "@/lib/projects/aliases";
import { loadPrototypeTask } from "@/lib/tasks/store";
import { legatusReviewTask } from "./legatusDecisions";
import { findSeatRound } from "./seatRounds";

/** Project the stored wake before any reader clips its lines or excerpts. */
export function legatusHistoryText(text: string, permits: (reviewId: string, taskId?: string) => boolean, allows: (project: string) => boolean,
  sourceRole?: "user" | "assistant" | "system" | "tool"): string {
  const projectLine = (line: string) => {
    const form = /^- \[agenda\] (pr_[a-f0-9]{32}) — (?:Form in ([^ ,]+)(?:, task ([^ ,]+))?|Delegatus issue report .* in ([^ ]+)|Shortened form\.)/.exec(line);
    if (form) {
      const source = form[2] ?? form[4];
      if (source && !allows(canonicalProject(source)) || !permits(form[1]!, form[3])) return "";
    } else if (line.startsWith("- [agenda] pr_") || /Form content(?: \(|:)/.test(line)) return "";
    return line;
  };
  const wake = /^Seat tick — legatus:/m.test(text);
  // Free-form Legatus output has no durable per-form source metadata. A
  // paraphrase can carry a foreign form without its review id, so readers
  // bound to member workspaces may only see user records and the structured
  // wake, whose form identities are resolved against stored rounds below.
  // Ordinary transcripts from an authorized project never use this projector.
  if (sourceRole !== undefined && sourceRole !== "user") return "";
  if (!wake && sourceRole !== "user") return "";
  const visible = wake ? text.split("\n").flatMap(line => {
    const projected = projectLine(line);
    return projected || !line ? [projected] : [];
  }).join("\n") : text;
  // Tool results and quotations outside the agenda carry the full review ID.
  // A record spanning several forms needs proof for each one.
  const withoutAgenda = wake ? visible.split("\n").filter(line => !line.startsWith("- [agenda] pr_")).join("\n") : visible;
  for (const [id] of withoutAgenda.matchAll(/\bpr_[a-f0-9]{32}\b/g)) if (!permits(id)) return "";
  if (!wake && /Form content(?: \(|:)/.test(text) && !/\bpr_[a-f0-9]{32}\b/.test(text)) return "";
  // Signed media is issued by the live form read, never by a transcript.
  return visible.replace(/\/api\/prototype-reviews\/media\?[^\s"<>\\]+/g, "[form media]");
}

export function legatusHistoryFormProject(reviewId: string, knownTask?: string): string | null {
  const seat = findSeatRound(reviewId);
  if (seat) return knownTask ? null : canonicalProject(seat.project);
  const id = knownTask ?? legatusReviewTask(reviewId);
  const task = id ? loadPrototypeTask(id) : null;
  const round = task?.prototypeReviews?.find(round => round.id === reviewId);
  return round && task && canonicalProject(round.project) === canonicalProject(task.project) ? canonicalProject(task.project) : null;
}

/** Raw tails contain engine JSON. Apply the same projection to complete
 * string values, with malformed or partial records left out. */
export function legatusHistoryTailLine(line: string, project: (text: string, role?: "user" | "assistant" | "system" | "tool") => string): string {
  try {
    const record = JSON.parse(line) as { type?: unknown; payload?: { type?: unknown; role?: unknown; message?: unknown; text?: unknown; content?: unknown; item?: unknown };
      message?: { role?: unknown; content?: unknown } };
    const payload = record.payload;
    // Both supported transcript formats store assistant messages and
    // reasoning without per-form project provenance.
    if (record.type === "assistant") return "";
    if (record.type === "response_item") {
      const item = payload?.item && typeof payload.item === "object" ? payload.item as typeof payload : payload;
      const userItem = item?.type === "user_message" || item?.type === "userMessage"
        || item?.type === "message" && item.role === "user";
      if (!userItem) return "";
      const visit = (value: unknown): unknown => {
        if (typeof value === "string") return project(value, "user");
        if (Array.isArray(value)) return value.map(visit);
        if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
        return value;
      };
      if (typeof item?.message === "string") item.message = project(item.message, "user");
      if (item?.content !== undefined) item.content = visit(item.content);
      return JSON.stringify(record);
    }
    if (record.type === "event_msg" && payload && typeof payload === "object") {
      const kind = payload.type;
      if (kind === "agent_message" || kind === "agent_reasoning" || kind === "reasoning" || kind === "reasoning_delta") return "";
      const body = typeof payload.message === "string" ? payload.message : typeof payload.text === "string" ? payload.text : null;
      if (body !== null) {
        const role = kind === "user_message" ? "user" : "tool";
        const visible = project(body, role);
        if (!visible) return "";
        payload.message = typeof payload.message === "string" ? visible : payload.message;
        if (typeof payload.text === "string") payload.text = visible;
      }
    } else if (record.type === "user" && record.message?.role === "user") {
      const visit = (value: unknown): unknown => {
        if (typeof value === "string") return project(value, "user");
        if (Array.isArray(value)) return value.map(visit);
        if (value && typeof value === "object") {
          const row = value as Record<string, unknown>;
          if (row.type === "tool_result") return { ...row, content: "[withheld]" };
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
        }
        return value;
      };
      record.message.content = visit(record.message.content);
    }
    return JSON.stringify(record);
  }
  catch { return ""; }
}
