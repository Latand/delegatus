import { redactMonitorText } from "@/lib/monitor/redact";
import type { PrototypeQuestion } from "./types";

export const LEGATUS_SHORTENED_FORM = "Shortened form. Open read_prototype_review with this reviewId.";

/** Render submitted text as JSON strings on one physical line. Clip after
 * redaction and count escaped units so quotes cannot inflate the wake. */
export function legatusFormPreview(submitted: readonly PrototypeQuestion[]): string {
  let shortened = submitted.length > 7;
  const quote = (value: string, limit: number) => {
    const clean = redactMonitorText(value).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
    let result = "";
    for (const char of clean) {
      // Escape markup delimiters used by Delegatus and by the transcript.
      const escaped = "<>[]`".includes(char) ? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}` : JSON.stringify(char).slice(1, -1);
      if (result.length + escaped.length > limit) { shortened = true; result += "…"; break; }
      result += escaped;
    }
    return `"${result}"`;
  };
  const questions = submitted.slice(0, 7).map(q =>
    `question ${quote(q.text, 80)}, recommended ${quote(q.options.find(option => option.recommended)?.label ?? "", 48)}`);
  return `Form content${shortened ? " (shortened; read_prototype_review has the full form)" : ""}: ${questions.join(" | ")}`;
}
