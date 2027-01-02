import type { DiffLine, Hunk } from "@/components/feed/diff";

/* The numbers beside a lane's changed lines (docs/design/lane-diff-comments.md
   §3), read from git's own hunk headers. Pure: no storage, no network. */

export const SHA_RE = /^[0-9a-f]{40}$/;

/** A diff row with its line number in each version it belongs to. */
export type NumberedRow = { line: DiffLine; start: boolean; old?: number; new?: number };

const HUNK_HEADER_RE = /^-(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** The start lines of a git hunk header as `finalizeFile` keeps it
    (`-25,7 +25,7 @@ context`), or null for any other header. */
export function parseHunkHeader(header: string | undefined): { old: number; new: number } | null {
  const match = header?.match(HUNK_HEADER_RE);
  return match ? { old: Number(match[1]), new: Number(match[2]) } : null;
}

/**
 * Every row of the hunks, numbered from its hunk header: a `-` row has only
 * `old`, a `+` row only `new`, a context row both. A hunk without a git header
 * has no numbers. The caps keep a prefix of each hunk, so the numbering of a
 * kept row never depends on a dropped one.
 */
export function numberRows(hunks: readonly Hunk[]): NumberedRow[] {
  const rows: NumberedRow[] = [];
  for (const hunk of hunks) {
    const start = parseHunkHeader(hunk.header);
    let oldLine = start?.old ?? 0;
    let newLine = start?.new ?? 0;
    hunk.lines.forEach((line, index) => {
      const row: NumberedRow = { line, start: index === 0 };
      if (start) {
        if (line.t !== "+") row.old = oldLine++;
        if (line.t !== "-") row.new = newLine++;
      }
      rows.push(row);
    });
  }
  return rows;
}
