import { canonicalProject } from "@/lib/projects/aliases";
import { loadPrototypeTask } from "@/lib/tasks/store";
import { legatusReviewTask } from "./legatusDecisions";
import { findSeatRound } from "./seatRounds";

/** Project the stored wake before any reader clips its lines or excerpts. */
export function legatusHistoryText(text: string, permits: (reviewId: string, taskId?: string) => boolean, allows: (project: string) => boolean): string {
  const projectLine = (line: string) => {
    const form = /^- \[agenda\] (pr_[a-f0-9]{32}) — (?:Form in ([^ ,]+)(?:, task ([^ ,]+))?|Delegatus issue report .* in ([^ ]+)|Shortened form\.)/.exec(line);
    if (form) {
      const source = form[2] ?? form[4];
      if (source && !allows(canonicalProject(source)) || !permits(form[1]!, form[3])) return "";
    } else if (line.startsWith("- [agenda] pr_") || /Form content(?: \(|:)/.test(line)) return "";
    return line;
  };
  const wake = /^Seat tick — legatus:/m.test(text);
  const visible = wake ? text.split("\n").flatMap(line => {
    const projected = projectLine(line);
    return projected || !line ? [projected] : [];
  }).join("\n") : text;
  // Tool results and quotations outside the agenda carry the full review ID.
  // A record spanning several forms needs proof for each one.
  const withoutAgenda = wake ? visible.split("\n").filter(line => !line.startsWith("- [agenda] pr_")).join("\n") : visible;
  if ([...withoutAgenda.matchAll(/\bpr_[a-f0-9]{32}\b/g)].some(([id]) => !permits(id))) return "";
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
export function legatusHistoryTailLine(line: string, project: (text: string) => string): string {
  let withheld = false;
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") {
      const visible = project(value);
      if (value && !visible) withheld = true;
      return visible;
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
    return value;
  };
  try {
    const visible = visit(JSON.parse(line));
    return withheld ? "" : JSON.stringify(visible);
  }
  catch { return ""; }
}
