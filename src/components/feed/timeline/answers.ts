import type { AnswerItem, Row } from "../items";

const isFigure = (row: Row | undefined): boolean => row?.kind === "item" && row.item.kind === "visual";

/** `next` is the kind of the row below, where a figure stands beside an answer
    or another figure: the two keep the distance they have within one text. */
export type AnswerPart = { continues?: boolean; whole?: string; wholeMs?: number | null; next?: "answer" | "visual" };

const answerOf = (row: Row | undefined): AnswerItem | null => row?.kind === "item" && row.item.kind === "answer" ? row.item : null;

/** An engine can write one answer in several records. The first has the head,
    and its Copy takes all of them; the end of a turn ends the answer. A figure
    the agent showed with a call between two of them is part of the answer, as
    the same figure written in its text is. */
export function answerParts(rows: readonly Row[], breaks: (row: Row) => boolean = () => false): Map<string, AnswerPart> {
  const parts = new Map<string, AnswerPart>();
  for (let i = 0; i < rows.length; i += 1) {
    if (!answerOf(rows[i])) continue;
    let end = i;
    for (;;) {
      if (answerOf(rows[end])!.turnMs !== null) break;
      let next = end + 1;
      while (isFigure(rows[next]) && !breaks(rows[next]!)) next += 1;
      if (!answerOf(rows[next]) || breaks(rows[next]!)) break;
      end = next;
    }
    if (end === i) continue;
    const texts = rows.slice(i, end + 1).flatMap((row) => answerOf(row) ?? []);
    parts.set(rows[i]!.key, { continues: false, whole: texts.map((item) => item.text).join("\n\n"), wholeMs: texts.at(-1)!.turnMs });
    for (let j = i + 1; j <= end; j += 1) if (answerOf(rows[j])) parts.set(rows[j]!.key, { continues: true });
    i = end;
  }
  rows.forEach((row, at) => {
    const below = rows[at + 1];
    const next = isFigure(below) ? "visual" : isFigure(row) && answerOf(below) ? "answer" : null;
    if (next && (isFigure(row) || answerOf(row))) parts.set(row.key, { ...parts.get(row.key), next });
  });
  return parts;
}
