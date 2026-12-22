import type { AnswerItem, Row } from "../items";

export type AnswerPart = { continues: boolean; whole?: string; wholeMs?: number | null };

const answerOf = (row: Row | undefined): AnswerItem | null => row?.kind === "item" && row.item.kind === "answer" ? row.item : null;

/** An engine can write one answer in several records. The first has the head,
    and its Copy takes all of them; the end of a turn ends the answer. */
export function answerParts(rows: readonly Row[], breaks: (row: Row) => boolean = () => false): Map<string, AnswerPart> {
  const parts = new Map<string, AnswerPart>();
  for (let i = 0; i < rows.length; i += 1) {
    if (!answerOf(rows[i])) continue;
    let end = i;
    while (answerOf(rows[end])!.turnMs === null && answerOf(rows[end + 1]) && !breaks(rows[end + 1]!)) end += 1;
    if (end === i) continue;
    const texts = rows.slice(i, end + 1).map((row) => answerOf(row)!);
    parts.set(rows[i]!.key, { continues: false, whole: texts.map((item) => item.text).join("\n\n"), wholeMs: texts.at(-1)!.turnMs });
    for (let j = i + 1; j <= end; j += 1) parts.set(rows[j]!.key, { continues: true });
    i = end;
  }
  return parts;
}
