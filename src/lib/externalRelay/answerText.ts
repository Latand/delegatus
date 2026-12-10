/** Render the Markdown subset as readable text for a plain-only delivery.
 * Leave ordinary text alone, including whitespace and literal punctuation. */
export function relayPlainText(source: string, scrub?: (text: string) => string): string {
  let formatted = false;
  const format = (text: string) => { formatted = true; return text; };
  const text = Bun.markdown.render(source, {
    heading: children => format(children + "\n\n"),
    paragraph: children => children + "\n\n",
    blockquote: children => format(children),
    code: children => format(children + "\n\n"),
    codespan: format,
    // A single identifier between underscores is literal text, not emphasis.
    strong: children => literalIdentifier(source, children, "__") ? `__${children}__` : format(children),
    emphasis: children => literalIdentifier(source, children, "_") ? `_${children}_` : format(children),
    strikethrough: format,
    link: (label, { href }) => format(/^https?:\/\//i.test(href) && label !== href ? `${label} ${href}` : label),
    // A plain chat cannot show a picture by address: keep its words and the address.
    image: (alt, { src }) => format(/^https?:\/\//i.test(src) ? alt.trim() ? `${alt} ${src}` : src : alt),
    list: (children, { depth }) => depth ? "\n" + children : children + "\n",
    listItem: (children, { depth, ordered, start, index, checked }) => {
      const marker = ordered ? `${(start ?? 1) + index}.` : "-";
      const task = checked === undefined ? "" : checked ? "[x] " : "[ ] ";
      return format(`${"  ".repeat(depth)}${marker} ${task}${children.trimEnd()}\n`);
    },
    table: children => format(children + "\n"),
    tr: children => children.trimEnd() + "\n",
    th: children => children + "  ",
    td: children => children + "  ",
    hr: () => format("\n"),
  }, { noIndentedCodeBlocks: true });
  const plain = formatted ? text.trimEnd() : source;
  // Removing formatting can join what used to be separate pieces of a secret.
  return scrub && plain !== source ? scrub(plain) : plain;
}

/** A single identifier written between underscores (__init__, _private_)
 * reads as itself in a plain chat; the renderer reports it as emphasis. The
 * same word with asterisks elsewhere in the source is formatting. */
function literalIdentifier(source: string, children: string, marker: "_" | "__"): boolean {
  return /^[\p{L}\p{N}_]+$/u.test(children) && source.includes(`${marker}${children}${marker}`) && !source.includes(`*${children}*`);
}

/** Reference definitions are syntax, never a bare address in the text. */
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]+\]:[^\n]*$/gm;

/** Whether an address appears in the text as itself: bare or as an
 * <autolink>, outside [label] and outside the (href) of a bracket link. */
function bareAddress(body: string, address: string): boolean {
  if (!address) return false;
  for (let at = body.indexOf(address); at >= 0; at = body.indexOf(address, at + 1)) {
    const before = body[at - 1] ?? "", after = body[at + address.length] ?? "";
    if (before === "[" && after === "]") continue;
    // Inside the (href) of a bracket link: no space or ")" since its "](".
    const destination = body.lastIndexOf("](", at);
    if (destination >= 0 && !/[\s)]/.test(body.slice(destination + 2, at))) continue;
    return true;
  }
  return false;
}

/** Whether a plain chat would show Markdown syntax literally: a link written
 * in brackets, inline or by reference, even when its label is the address;
 * an image; emphasis with asterisks or underscores, including escaped or
 * nested content; code, a heading or a table. Bare URLs, <autolinks>, list
 * markers and a single identifier between underscores read the same as plain
 * text and do not count. */
export function relayMarkdownFormatting(source: string): boolean {
  let found = false;
  const mark = (text: string) => { found = true; return text; };
  const body = source.replace(REFERENCE_DEFINITION, "");
  Bun.markdown.render(source, {
    heading: mark, code: mark, codespan: mark, strikethrough: mark, table: mark, image: mark,
    strong: children => literalIdentifier(source, children, "__") ? children : mark(children),
    emphasis: children => literalIdentifier(source, children, "_") ? children : mark(children),
    // The renderer reports <href>, a bare address and [href](href) alike; only
    // the source tells the bracket form, which posts literally in a plain chat.
    link: (label, { href }) => (label === href || href === `http://${label}` || href === `mailto:${label}`) && bareAddress(body, label) ? label : mark(label),
    paragraph: children => children, blockquote: children => children,
    list: children => children, listItem: children => children, tr: children => children, th: children => children, td: children => children,
    hr: () => "",
  }, { noIndentedCodeBlocks: true });
  return found;
}
