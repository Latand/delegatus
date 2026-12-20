/** Source coordinates are UTF-16 indices, the same units as Bot API entities. */
interface InlineLink { start: number; labelEnd: number; end: number; target: string }

export function mentionId(target: string): number | null {
  const match = /^tg:\/\/user\?id=([1-9]\d{0,15})$/.exec(target);
  const id = match && Number(match[1]);
  return id && id < 2 ** 52 ? id : null;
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
  const tokens = /^(?:[ \t>]*>)? {0,3}(?:(`{3,})(?!`)([^`\n]*)$|(~{3,})([^\n]*))|^(?: {4}|\t)[^\n]*|\\[\s\S]|`+|!?\[|\]|\n/gm;
  let fence: string | undefined;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(source))) {
    const token = match[0], at = match.index;
    const marker = match[1] ?? match[3];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && !(match[2] ?? match[4]).trim()) fence = undefined;
      brackets.length = 0;
    } else if (fence) continue;
    else if (token.startsWith("`")) tokens.lastIndex = nextTick.get(at) ?? tokens.lastIndex;
    else if (token === "\n") brackets.length = 0;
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
