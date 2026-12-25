import type { Figure } from "./view";

/*
 * What the page says first: a small table with a row per measure and a column
 * per period, today beside the chosen one. What was not read stands under it
 * in plain words.
 */

export interface AnswerRow {
  key: string;
  label: string;
  /** The measure's colour in the chart beside the table. */
  color?: string;
  figures: readonly Figure[];
  /** The figure the eye should land on. */
  first?: boolean;
}

export function Answer({ columns, rows, gaps, elsewhere }: { columns: readonly string[]; rows: readonly AnswerRow[]; /** One sentence each. */ gaps: readonly string[]; /** Spend the table does not hold. */ elsewhere: string | null }) {
  return (
    <section className="w-full max-w-[400px]" data-activity-answer="">
      {/* The columns keep their places whatever stands in them. */}
      <table className="border-collapse text-left">
        <thead>
          <tr className="text-body text-secondary">
            <td className="w-[88px]" />
            {columns.map((column) => <th key={column} scope="col" className="h-8 whitespace-nowrap p-0 font-semibold min-[360px]:min-w-[120px] min-[900px]:min-w-[136px]">{column}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} data-activity-answer-row={row.key}>
              <th scope="row" className="pr-2 text-body font-semibold text-secondary">
                <span className="flex items-center gap-2 whitespace-nowrap"><span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-[3px]" style={{ background: row.color }} />{row.label}</span>
              </th>
              {row.figures.map((figure, index) => (
                <td key={index} className={`whitespace-nowrap py-1 pr-3 leading-none last:pr-0 tracking-[-0.02em] text-primary tabular-nums ${row.first ? "text-[38px] font-semibold max-sm:text-[34px]" : "text-[26px] font-medium max-sm:text-[24px]"}`}>
                  <span className="sr-only">{figure.spoken}</span>
                  <span aria-hidden><Big text={figure.text} /></span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <Gaps lines={gaps} />
      {elsewhere ? <Elsewhere text={elsewhere} /> : null}
    </section>
  );
}

/** The line about Codex work on other machines and in its cloud. */
export function Elsewhere({ text }: { text: string }) {
  return <p className="mt-3 text-body leading-5 text-primary" data-activity-elsewhere="">{text}</p>;
}

/** What was not read, a sentence each. */
function Gaps({ lines }: { lines: readonly string[] }) {
  if (!lines.length) return null;
  return (
    <div className="mt-3 grid gap-1.5 text-body leading-5 text-primary" data-activity-gaps="">
      {lines.map((line) => <p key={line} className="flex gap-2"><span aria-hidden className="mx-px mt-1.5 h-2 w-2 shrink-0 rounded-full bg-warning" />{line}</p>)}
    </div>
  );
}

/** Numbers large, their units small beside them. A plus belongs to the number. */
function Big({ text }: { text: string }) {
  return text.split(/(\s*\p{L}[\p{L}.]*)/u).map((part, index) => index % 2 ? <span key={index} className={`whitespace-pre text-[0.5em] font-semibold tracking-normal text-secondary ${/^\s/.test(part) ? "" : "ml-[0.15em]"}`}>{part}</span> : part);
}
