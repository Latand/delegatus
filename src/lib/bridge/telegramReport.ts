import { sectionHeading, sectionLines, type CutReport } from "./reportRender";
import { SECTION_EMOJI } from "./reportWords";

/*
 * The Telegram copy of a manager report (docs/design/orchestrator-reports.md
 * §5.5), rendered from the same cut report as the bridge copy, so both list
 * exactly the same items.
 *
 * Compact, as the operator asked on 26.09: line 1 is the class emoji, the bold
 * name and kind, and the local time; line 2 is the summary; every section
 * goes inside one expandable blockquote, which Telegram shows collapsed. A copy
 * for a chat other people read carries no `<a>` tag and the scrubber has already
 * removed URLs and domains, so Telegram has nothing to preview there. A number this project's forge
 * cache knows as one of its pull requests reads "PR 2233"; any other `#N`
 * stays as plain text.
 */

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Whether a number is one of this project's pull requests. */
export interface PullRequestLookup {
  has(number: number): boolean;
}

/** `#2233` → `PR 2233` for a known pull request; everything else untouched. */
export function pullRequestText(text: string, pullRequests: PullRequestLookup): string {
  return text.replace(/#(\d+)\b/g, (whole, digits: string) => (pullRequests.has(Number(digits)) ? `PR ${digits}` : whole));
}

/** What an owner-private copy links to: its pull request or task page, and the
 * revision its question is about. */
export type ReportSubjectLine = { label: string; url: string; revision?: { label: string; url: string } };

const link = ({ label, url }: { label: string; url: string }) => `<a href="${escapeHtml(url).replace(/"/g, "&quot;")}">${escapeHtml(label)}</a>`;

/** `subject` is only for a copy sent to the owner's private chat. A chat other
 * people read gets no link: its reference stays with the stored report. */
export function renderTelegram(cut: CutReport, pullRequests: PullRequestLookup = new Set<number>(), subject: ReportSubjectLine | null = null): string {
  const text = (value: string) => escapeHtml(pullRequestText(value, pullRequests));
  const lines = [`${cut.emoji} <b>${text(`${cut.name} · ${cut.kind}`)}</b> · ${text(cut.when)}`];
  if (cut.summary) lines.push(text(cut.summary));
  if (subject) lines.push([subject, ...(subject.revision ? [subject.revision] : [])].map(link).join(" · "));
  const blocks = cut.sections.map((section) => [
    `${SECTION_EMOJI[section.id]} <b>${text(sectionHeading(section, cut.locale))}</b>`,
    ...sectionLines(section, cut.locale).map((line) => `• ${text(line)}`),
  ].join("\n"));
  const html = blocks.length > 0
    ? `${lines.join("\n")}\n<blockquote expandable>${blocks.join("\n────────\n")}</blockquote>`
    : lines.join("\n");
  /* The shared cut bounds the displayed text. Escaping can make the HTML
     longer than 4 096 characters; Telegram measures after entity parsing. */
  return html;
}
