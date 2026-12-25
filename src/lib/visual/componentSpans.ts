import { parseReview } from "@/lib/review";

/*
 * The one scanner for visual components in an assistant's answer
 * (docs/investigations/intelligent-ui.md, section 2). Its input is one text
 * unit: one Claude `text` part or one Codex agent message. It has no React in
 * it, so the feed reducer, the renderer on both passes and a server-side
 * projection can all read the same spans from the same text.
 */

/** The renderer's own fence rules; `markdown.tsx` imports them from here. */
export const FENCE_OPEN_RE = /^\s*```/;
export const FENCE_CLOSE_RE = /^\s*```\s*$/;

/** The fixed set: a chart, a diagram, and the timeline, key metrics and comparison cards. */
export const COMPONENT_LANGUAGES = ["chart", "mermaid", "timeline", "metrics", "compare"] as const;
export type ComponentLanguage = (typeof COMPONENT_LANGUAGES)[number];

/**
 * Why a registered block is shown as its source. Each
 * has its own words on the block, so a reader can tell a block the agent got
 * wrong from one that was cut off or one the Viewer would not draw.
 */
export type ComponentFailure =
  /** The body does not parse or breaks the component's schema. */
  | "invalid"
  /** The message ended before the closing fence. */
  | "cut-off"
  /** Over a size or structure limit. */
  | "too-large"
  /** Past the per-message cap. */
  | "too-many"
  /** A diagram ran past its deadline. */
  | "slow"
  /** A diagram type off the allow-list. */
  | "unsupported"
  /** Anything else: the code did not load, the renderer threw, the reply was refused. */
  | "failed";

/** At most this many components draw in one message; further blocks stay raw. */
export const COMPONENTS_PER_MESSAGE = 12;

const VERDICT_TOKEN_RE = /REQUEST_CHANGES|APPROVE|COMMENT/;

/* The info string is exactly a registered language: ```chart, nothing after. */
const COMPONENT_OPEN_RE = /^\s*```([a-z]+)\s*$/;

export function componentLanguage(openingLine: string): ComponentLanguage | null {
  const lang = openingLine.match(COMPONENT_OPEN_RE)?.[1];
  return lang && (COMPONENT_LANGUAGES as readonly string[]).includes(lang) ? lang as ComponentLanguage : null;
}

export interface ComponentSpan {
  lang: ComponentLanguage;
  /** Offsets into the unit: the opening fence's first character and one past
      the closing fence line's last character (its newline excluded). */
  start: number;
  end: number;
  /** The lines between the fences, joined as the renderer joins them. */
  body: string;
  /** Zero-based line number of the opening fence. */
  line: number;
}

/**
 * The predicate the settled reducer uses for a review: a unit the review
 * parser recognises is one review card, drawn without the registry, so a
 * fence inside it stays a code block.
 */
export function unitIsReview(unitText: string): boolean {
  /* The parser is what the reducer asks; the token test only spares it the
     work on the common answer that names no verdict at all. */
  if (!VERDICT_TOKEN_RE.test(unitText)) return false;
  return parseReview(unitText.trim(), null) !== null;
}

/**
 * Every closed fence of the unit, in the renderer's reading: an opening line,
 * then the first closing line after it. A fence that runs to the end of the
 * text is interrupted and is no span. `closedByNewline: false` also accepts a
 * closing fence that is the unit's last line with no newline after it, which
 * is what a completed part looks like.
 */
function closedFences(unitText: string): { open: string; start: number; end: number; body: string; line: number }[] {
  const lines = unitText.split("\n");
  const found: { open: string; start: number; end: number; body: string; line: number }[] = [];
  let offset = 0;
  let i = 0;
  while (i < lines.length) {
    if (!FENCE_OPEN_RE.test(lines[i])) {
      offset += lines[i].length + 1;
      i++;
      continue;
    }
    const first = i;
    const start = offset;
    offset += lines[i].length + 1;
    i++;
    while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i])) {
      offset += lines[i].length + 1;
      i++;
    }
    if (i >= lines.length) break;
    found.push({ open: lines[first], start, end: offset + lines[i].length, body: lines.slice(first + 1, i).join("\n"), line: first });
    offset += lines[i].length + 1;
    i++;
  }
  return found;
}

/**
 * The spans of the closed fences whose language is registered, at most
 * `COMPONENTS_PER_MESSAGE` of them. A review unit has none.
 */
export function componentSpans(unitText: string): ComponentSpan[] {
  if (!unitText.includes("```")) return [];
  if (unitIsReview(unitText)) return [];
  const spans: ComponentSpan[] = [];
  for (const fence of closedFences(unitText)) {
    const lang = componentLanguage(fence.open);
    if (!lang) continue;
    spans.push({ lang, start: fence.start, end: fence.end, body: fence.body, line: fence.line });
    if (spans.length === COMPONENTS_PER_MESSAGE) break;
  }
  return spans;
}

/** The unit with its component spans cut out: what the blob test measures. */
export function withoutComponentSpans(unitText: string, spans: readonly ComponentSpan[] = componentSpans(unitText)): string {
  if (!spans.length) return unitText;
  let out = "";
  let at = 0;
  for (const span of spans) {
    out += unitText.slice(at, span.start);
    at = span.end;
  }
  return out + unitText.slice(at);
}

/** Whether `offset` falls inside a component span (a citation match that
    begins there is no match). */
export function insideComponentSpan(spans: readonly ComponentSpan[], offset: number): boolean {
  return spans.some((span) => offset >= span.start && offset < span.end);
}
