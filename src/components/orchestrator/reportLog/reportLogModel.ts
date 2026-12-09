import type { ReportLogCard, ReportLogEntry } from "@/lib/bridge/reportLog";

/*
 * The report log's pure half (#2146): how a body splits into text and links,
 * how an entry's time reads, and where the operator last looked.
 */

export type BodySegment =
  | { kind: "text"; text: string }
  | { kind: "github"; text: string; href: string }
  | { kind: "card"; text: string; card: ReportLogCard };

/* `#123`, or `owner/repo#123`, not inside a word or a URL fragment. */
const ISSUE_REF = /(?<![\w/&#])(?:([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+))?#(\d+)(?![\w-])/g;
const ID_CHAR = /[A-Za-z0-9._-]/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The body as written, cut into text and links: `#123` to the project's GitHub
 * repository (none without one), `owner/repo#123` to that repository, and every
 * card id the server said the board knows to that card.
 */
export function bodySegments(body: string, github: string | null, cards: readonly ReportLogCard[]): BodySegment[] {
  const spans: { start: number; end: number; segment: BodySegment }[] = [];
  for (const match of body.matchAll(ISSUE_REF)) {
    const repository = match[1] ?? github;
    if (!repository) continue;
    spans.push({
      start: match.index,
      end: match.index + match[0].length,
      segment: { kind: "github", text: match[0], href: `https://github.com/${repository}/issues/${match[2]}` },
    });
  }
  for (const card of cards) {
    for (const match of body.matchAll(new RegExp(escapeRegExp(card.id), "g"))) {
      const before = body[match.index - 1];
      const after = body[match.index + card.id.length];
      if ((before && ID_CHAR.test(before)) || (after && ID_CHAR.test(after) && !/[.]/.test(after))) continue;
      spans.push({ start: match.index, end: match.index + card.id.length, segment: { kind: "card", text: card.id, card } });
    }
  }
  spans.sort((left, right) => left.start - right.start || right.end - left.end);
  const segments: BodySegment[] = [];
  let at = 0;
  for (const span of spans) {
    if (span.start < at) continue;
    if (span.start > at) segments.push({ kind: "text", text: body.slice(at, span.start) });
    segments.push(span.segment);
    at = span.end;
  }
  if (at < body.length) segments.push({ kind: "text", text: body.slice(at) });
  return segments;
}

const ENTRY_TIME_OPTIONS = {
  clock: { hour: "2-digit", minute: "2-digit", hour12: false },
  day: { day: "numeric", month: "short" },
  yearDay: { day: "numeric", month: "short", year: "numeric" },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;
const ENTRY_TIME_FORMATS = new Map<string, Intl.DateTimeFormat>();

function entryTimeFormat(locale: string, kind: keyof typeof ENTRY_TIME_OPTIONS): Intl.DateTimeFormat {
  const key = JSON.stringify([locale, kind]);
  let formatter = ENTRY_TIME_FORMATS.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, ENTRY_TIME_OPTIONS[kind]);
    // The public helper accepts arbitrary locale strings; bound retained formats.
    if (ENTRY_TIME_FORMATS.size >= 48) ENTRY_TIME_FORMATS.delete(ENTRY_TIME_FORMATS.keys().next().value!);
    ENTRY_TIME_FORMATS.set(key, formatter);
  }
  return formatter;
}

/** The entry's local time: the clock alone today, the day and the clock before. */
export function entryTime(at: string, locale: string, now: Date = new Date()): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const clock = entryTimeFormat(locale, "clock").format(date);
  if (sameDay) return clock;
  const day = entryTimeFormat(locale, date.getFullYear() === now.getFullYear() ? "day" : "yearDay").format(date);
  return `${day} ${clock}`;
}

const SEEN_KEY = (project: string) => `llvReportLogSeen:${project}`;

/** The newest seq the operator has seen, or null before they ever looked. */
export function readSeenSeq(project: string): number | null {
  try {
    const value = Number(window.localStorage.getItem(SEEN_KEY(project)));
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function writeSeenSeq(project: string, seq: number): void {
  try {
    const held = readSeenSeq(project);
    if (held !== null && held >= seq) return;
    window.localStorage.setItem(SEEN_KEY(project), String(seq));
  } catch {
    /* private mode: every open starts with nothing marked */
  }
}

/**
 * The newest page merged into what the log holds. A page that does not reach
 * back to the held head (more arrived than one page holds) replaces the list,
 * so the log never shows a hole.
 */
export function mergeNewest(
  held: readonly ReportLogEntry[],
  heldBefore: number | null,
  page: { entries: readonly ReportLogEntry[]; nextBefore: number | null },
): { entries: ReportLogEntry[]; nextBefore: number | null } {
  if (held.length === 0) return { entries: [...page.entries], nextBefore: page.nextBefore };
  const head = held[0]!.seq;
  const fresh = page.entries.filter((entry) => entry.seq > head);
  const oldest = page.entries.at(-1);
  if (page.nextBefore !== null && oldest && oldest.seq > head) return { entries: [...page.entries], nextBefore: page.nextBefore };
  return { entries: [...fresh, ...held], nextBefore: heldBefore };
}

export type ReportLogRow = { kind: "report"; key: string; entry: ReportLogEntry };

/** The log as one timeline, newest first: the orchestrator's reports by time. */
export function reportLogRows(entries: readonly ReportLogEntry[]): ReportLogRow[] {
  return entries
    .map((entry) => ({ at: Date.parse(entry.at), row: { kind: "report" as const, key: `r:${entry.seq}`, entry } }))
    .sort((left, right) => (right.at || 0) - (left.at || 0))
    .map((item) => item.row);
}
