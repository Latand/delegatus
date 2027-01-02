/** Source coordinates are UTF-16 indices, the same units as Bot API entities. */
interface InlineLink { start: number; labelEnd: number; end: number; target: string }

export function mentionId(target: string): number | null {
  const match = /^tg:\/\/user\?id=([1-9]\d{0,15})$/.exec(target);
  const id = match && Number(match[1]);
  return id && id < 2 ** 52 ? id : null;
}

function indentColumns(whitespace: string, column = 0): number {
  for (const char of whitespace) column += char === "\t" ? 4 - column % 4 : 1;
  return column;
}

/** Find inline links without rendering the surrounding Markdown. Pair delimiters
 * once so a string of unmatched brackets or parentheses stays cheap to scan. */
export function* inlineLinks(source: string): Generator<InlineLink> {
  if (!source.includes("](")) return;
  const parentheses: number[] = [];
  const closes = new Map<number, number>();
  const lastTick = new Map<number, number>();
  const nextTick = new Map<number, number>();
  for (const match of source.matchAll(/\\[\s\S]|`+|[()]/g)) {
    const token = match[0], at = match.index;
    if (token === "(") parentheses.push(at);
    else if (token === ")") {
      const open = parentheses.pop();
      if (open !== undefined) closes.set(open, at);
    } else if (token.startsWith("`")) {
      const last = lastTick.get(token.length);
      if (last !== undefined) nextTick.set(last, at + token.length);
      lastTick.set(token.length, at);
    }
  }

  const brackets: number[] = [];
  const tokens = /^(?:[ \t>]*>)? {0,3}(?:(`{3,})(?!`)([^`\n]*)$|(~{3,})([^\n]*))|\\[\s\S]|`+|!?\[|\]|\n/gm;
  // An empty alternative rather than `?`: a quantified group may not match the
  // empty string, which would leave a blank line's capture undefined.
  const linePrefix = /([ \t]*)(?:(\r?(?=\n|$))|([-+*]|\d{1,9}[.)])([ \t]+|(?=\r?(?:\n|$)))|)/y;
  const thematicBreak = /([*-])(?:[ \t]*\1){2,}[ \t]*(?=\r?(?:\n|$))/y;
  let afterBlankOrCode = true;
  let listIndent = 0;
  const skipIndentedCode = (start: number) => {
    linePrefix.lastIndex = start;
    const [, leading, blank, bullet, padding] = linePrefix.exec(source)!;
    if (blank !== undefined) {
      afterBlankOrCode = true;
      return;
    }
    const indent = indentColumns(leading);
    if (indent < listIndent) listIndent = 0;
    // An indented block can't interrupt prose or a continuation of an open list.
    if (indent >= 4 && afterBlankOrCode && !listIndent) {
      const end = source.indexOf("\n", start);
      tokens.lastIndex = end === -1 ? source.length : end;
      return;
    }
    afterBlankOrCode = false;
    if (bullet && !listIndent) {
      // Thematic breaks take precedence over list markers.
      thematicBreak.lastIndex = start + leading.length;
      if (thematicBreak.test(source)) return;
      const markerEnd = indent + bullet.length;
      const gap = indentColumns(padding, markerEnd) - markerEnd;
      listIndent = markerEnd + (gap >= 1 && gap <= 4 ? gap : 1);
    }
  };
  skipIndentedCode(0);

  let fence: string | undefined;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(source))) {
    const token = match[0], at = match.index;
    const marker = match[1] ?? match[3];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && !(match[2] ?? match[4]).trim()) {
        fence = undefined;
        afterBlankOrCode = true;
      }
      brackets.length = 0;
    } else if (token.endsWith("\n")) {
      if (token === "\n") brackets.length = 0;
      if (!fence) skipIndentedCode(tokens.lastIndex);
    } else if (fence) continue;
    else if (token.startsWith("`")) tokens.lastIndex = nextTick.get(at) ?? tokens.lastIndex;
    else if (token === "[" || token === "![") brackets.push(at);
    else if (token === "]" && brackets.length) {
      const start = brackets.pop()!;
      const close = closes.get(at + 1);
      if (close === undefined || start + 1 === at) continue;
      const target = source.slice(at + 2, close);
      if (source[start] === "[" && /^[a-z][a-z\d+.-]*:/i.test(target) && !/[\r\n]/.test(target)) {
        yield { start, labelEnd: at, end: close + 1, target };
      }
      tokens.lastIndex = close + 1;
      brackets.length = 0;
    }
  }
}
