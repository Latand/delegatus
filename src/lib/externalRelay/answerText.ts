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
    strong: format,
    emphasis: format,
    strikethrough: format,
    link: (label, { href }) => format(/^https?:\/\//i.test(href) && label !== href ? `${label} (${href})` : label),
    image: format,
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

/** Whether a plain chat would show Markdown syntax literally: a labelled
 * link, emphasis, code, a heading or a table. Bare URLs, autolinks and
 * list markers read the same as plain text and do not count. */
export function relayMarkdownFormatting(source: string): boolean {
  let found = false;
  const mark = (text: string) => { found = true; return text; };
  Bun.markdown.render(source, {
    heading: mark, code: mark, codespan: mark, strong: mark, emphasis: mark, strikethrough: mark, table: mark,
    link: (label, { href }) => label !== href ? mark(label) : label,
    paragraph: children => children, blockquote: children => children, image: children => children,
    list: children => children, listItem: children => children, tr: children => children, th: children => children, td: children => children,
    hr: () => "",
  }, { noIndentedCodeBlocks: true });
  return found;
}
