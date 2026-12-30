/* JSON as a tool's output carries it: after a diagnostic, several values in a
 * row, cut off at the provider's limit, or written inside a string. Each value
 * is read as far as it reads as JSON, so its fields are known by their names.
 * Every character is looked at a bounded number of times, whatever the text. */

type Holder = unknown[] | Record<string, unknown>;
type Portion = { value: unknown; end: number; altered: boolean };
export type StructuredTextRules = {
  /** Whether everything this field holds goes, so its end has to be found even where it stops reading as JSON. */
  hides: (key: string) => boolean;
  /** The value without what must not be shown; `key` names it where the text does. */
  clean: (value: unknown, key: string) => unknown;
};

const LITERAL = /(?:-?\d[\d.]*(?:[eE][+-]?\d+)?|true|false|null|True|False|None)(?![\w.])/y;
const WORDS: Record<string, unknown> = { true: true, True: true, false: false, False: false, null: null, None: null };

const ESCAPED_QUOTE = /(?:\\[nrt]|\s)*\\+"/y;

function pastSpace(source: string, at: number): number {
  while (at < source.length && source.charCodeAt(at) <= 32) at++;
  return at;
}
/** Whether the bracket at `at` opens a value written inside a string: `{\"name\": …`. */
function opensEscaped(source: string, at: number): boolean {
  ESCAPED_QUOTE.lastIndex = pastSpace(source, at + 1);
  return source[ESCAPED_QUOTE.lastIndex] === "\\" && ESCAPED_QUOTE.test(source);
}

/** A quoted string from its opening quote; one that is cut off holds the rest of the text. */
function readString(source: string, at: number): { value: string; end: number; closed: boolean } {
  const quote = source[at]!;
  let end = at + 1;
  while (end < source.length && source[end] !== quote) end += source[end] === "\\" ? 2 : 1;
  const closed = end < source.length;
  return { value: unescaped(source.slice(at + 1, closed ? end : source.length)), end: closed ? end + 1 : source.length, closed };
}
function unescaped(inner: string): string {
  if (!inner.includes("\\")) return inner;
  try { return JSON.parse(`"${inner}"`) as string; } catch { return inner.replace(/\\(["'\\/])/g, "$1"); }
}

/** Past the bracket that closes `depth` open ones, or -1 when the text ends first or `limit` characters were read. */
function balancedEnd(source: string, at: number, depth: number, limit: number): number {
  const stop = Math.min(source.length, at + limit);
  while (at < stop) {
    const sign = source[at]!;
    if (sign === '"') { at = readString(source, at).end; continue; }
    if (sign === "{" || sign === "[") depth++;
    else if ((sign === "}" || sign === "]") && --depth === 0) return at + 1;
    at++;
  }
  return -1;
}

/** The value that opens at `from`. Where it stops being JSON, what was read so far stands as the value. */
function readPortion(source: string, from: number, hides: (key: string) => boolean): Portion {
  const stack: { into: Holder; hidden: boolean }[] = [];
  let root: Holder | undefined, key: string | null = null, at = from, end = from, altered = false;
  const put = (value: unknown) => {
    const into = stack.at(-1)?.into;
    if (!into) root = value as Holder;
    else if (Array.isArray(into)) into.push(value);
    // A field written twice keeps its last value only, so the text as printed says more than was checked.
    else { altered ||= key! in into; into[key!] = value; }
    key = null;
  };
  for (;;) {
    at = pastSpace(source, at);
    const top = stack.at(-1), sign = source[at];
    if (top && key === null && sign === (Array.isArray(top.into) ? "]" : "}")) {
      stack.pop(); end = ++at;
      if (!stack.length) return { value: root, end, altered };
      continue;
    }
    if (top && key === null && sign === ",") { at++; continue; }
    if (top && key === null && !Array.isArray(top.into) && (sign === '"' || sign === "'")) {
      const word = readString(source, at), colon = pastSpace(source, word.end);
      if (word.closed && source[colon] === ":") { key = word.value; at = colon + 1; continue; }
    } else if (!top || key !== null || Array.isArray(top.into)) {
      if ((sign === "{" || sign === "[") && !opensEscaped(source, at)) {
        // Without a prototype, so a field called `__proto__` is a field like any other.
        const into: Holder = sign === "[" ? [] : Object.create(null) as Record<string, unknown>, hidden = !!top?.hidden || key !== null && hides(key);
        put(into); stack.push({ into, hidden }); end = ++at;
        continue;
      }
      if (sign === '"' || sign === "'") { const word = readString(source, at); put(word.value); at = end = word.end; continue; }
      LITERAL.lastIndex = at;
      const word = LITERAL.exec(source)?.[0];
      if (word !== undefined) { put(word in WORDS ? WORDS[word] : Number.isNaN(Number(word)) ? word : Number(word)); at = end = LITERAL.lastIndex; continue; }
    }
    // Not JSON from here on, or cut off. What a hidden field holds goes to its own end, and the rest is read on.
    const hidden = stack.findIndex(frame => frame.hidden);
    if (hidden < 0) return { value: root, end, altered };
    const closed = balancedEnd(source, at, stack.length - hidden, Infinity);
    if (closed < 0) return { value: root, end: source.length, altered };
    stack.length = hidden; key = null; at = end = closed;
  }
}

/** The name written in front of the value at `at`, as in `"name": {` or `name = [`. */
function nameBefore(source: string, at: number): string {
  let last = at - 1;
  const spaces = () => { for (let count = 0; count < 8 && last >= 0 && source.charCodeAt(last) <= 32; count++) last--; };
  spaces();
  if (source[last] !== ":" && source[last] !== "=") return "";
  last--; spaces();
  if (source[last] === '"' || source[last] === "'") last--;
  if (source[last] === "\\") last--;
  let first = last;
  while (first >= 0 && last - first < 100 && /[\w.$-]/.test(source[first]!)) first--;
  return source.slice(first + 1, last + 1);
}

/** The text with each JSON value in it cleaned by its fields. A value that gives nothing away stays as it was printed. */
export function cleanStructuredText(source: string, rules: StructuredTextRules): string {
  const opening = /[{[]/g;
  let written = "", from = 0, looks = 4 * source.length + 1_000;
  const replace = (at: number, end: number, value: string) => { written += source.slice(from, at) + value; from = end; };
  for (let found = opening.exec(source); found; found = opening.exec(source)) {
    const at = found.index;
    if (opensEscaped(source, at)) {
      // What it says is read once the string around it is, and put back the way it was written.
      let end = at + 1;
      while (end < source.length && source[end] !== '"') end += source[end] === "\\" ? 2 : 1;
      end = Math.min(end, source.length);
      const said = unescaped(source.slice(at, end)), cleaned = cleanStructuredText(said, rules);
      if (cleaned !== said) replace(at, end, JSON.stringify(cleaned).slice(1, -1));
      opening.lastIndex = end;
      continue;
    }
    const key = nameBefore(source, at), portion = readPortion(source, at, rules.hides);
    let { end } = portion;
    if (key && rules.hides(key)) {
      // The value may be in a language's own notation, or the only line of it that a search printed.
      const closed = balancedEnd(source, at, 0, looks);
      looks -= (closed < 0 ? source.length : closed) - at;
      const line = source.indexOf("\n", at);
      end = Math.max(end, closed >= 0 ? closed : looks <= 0 || line < 0 ? source.length : line);
    }
    const cleaned = rules.clean(portion.value, key);
    if (portion.altered || typeof cleaned === "string" || !same(cleaned, portion.value)) {
      replace(at, end, typeof cleaned === "string" ? cleaned : JSON.stringify(cleaned, null, source.slice(at, end).includes("\n") ? 2 : 0));
    }
    opening.lastIndex = Math.max(end, at + 1);
  }
  return from ? written + source.slice(from) : source;
}

/** Compared by the cleaned value, whose depth is bounded; what was cut out of it differs already. */
function same(cleaned: unknown, value: unknown): boolean {
  if (cleaned === value) return true;
  if (!cleaned || !value || typeof cleaned !== "object" || typeof value !== "object" || Array.isArray(cleaned) !== Array.isArray(value)) return false;
  const left = Object.entries(cleaned), right = Object.keys(value);
  return left.length === right.length && left.every(([key, item], index) => key === right[index] && same(item, (value as Record<string, unknown>)[key]));
}
