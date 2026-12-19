import { Children, isValidElement, type ReactElement } from "react";
import { describe, expect, test } from "bun:test";

import { renderToStaticMarkup } from "react-dom/server";

import { advanceMdStream, createMdStream, md, mdBlocks, ReportPictures } from "./markdown";

import { chatMention, stageMention } from "@/lib/reportMedia/mention";
import { PictureConversation, GalleryOwnerProvider } from "./Lightbox";
import { InboxImageCard } from "./InboxImage";
import { ImageCard } from "./cards/ImageCard";

test("the first render labels each thumbnail and scopes paths to the displayed record", () => {
  const local = "![board](/fixture/board.png)";
  const mention = stageMention("ab12cd34", 9);
  const report = renderToStaticMarkup(<ReportPictures text={local + " ![link](https://example.org/a.png)"} mention={mention} />);
  expect(report).toContain("/api/image?path=%2Ffixture%2Fboard.png&amp;mention=" + mention);
  expect(report).toContain("data-material-pending");
  expect(report).not.toContain("<img");
  expect(report).not.toContain("example.org");
  const conversation = "conversation_fixture";
  const chat = renderToStaticMarkup(<PictureConversation.Provider value={conversation}>
    <GalleryOwnerProvider value={{ kind: "prose", sourceId: "first" }}>{md(local)}</GalleryOwnerProvider>
    <GalleryOwnerProvider value={{ kind: "tool", id: "second" }}><ImageCard path="/fixture/board.png" /></GalleryOwnerProvider>
    <InboxImageCard name="upload.png" path="/fixture/upload.png" />
    {md("![remote](https://example.org/other.png)")}
  </PictureConversation.Provider>);
  expect(chat).toContain("/api/image?path=%2Ffixture%2Fboard.png&amp;mention=" + chatMention(conversation, "first"));
  expect(chat).toContain("/api/artifact?path=%2Ffixture%2Fboard.png&amp;mention=" + chatMention(conversation, "second"));
  expect(chat.match(/data-material-pending=/g)).toHaveLength(2);
  expect(chat.match(/data-material-source=/g)).toHaveLength(2);
  expect(chat).not.toContain('src="/api/image?path=');
  expect(chat).not.toContain(conversation);
});

type AnchorProps = { href?: string; label?: string };
type ImgProps = { alt?: string; src?: string };

function findAnchor(rendered: ReturnType<typeof md>): ReactElement<AnchorProps> {
  const link = Children.toArray(rendered).find(
    (node): node is ReactElement<AnchorProps> => isValidElement(node) && Boolean((node.props as AnchorProps).href),
  );
  if (!link) throw new Error("no anchor rendered");
  return link;
}

/* An anchor can sit inside another element (a link wrapped in bold), so collect
   them by walking the whole rendered tree instead of its top level only. */
function collectAnchors(node: unknown, found: ReactElement<AnchorProps>[] = []): ReactElement<AnchorProps>[] {
  for (const child of Children.toArray(node as ReturnType<typeof md>)) {
    if (!isValidElement(child)) continue;
    const props = child.props as AnchorProps & { children?: unknown };
    if (typeof props.href === "string") found.push(child as ReactElement<AnchorProps>);
    else collectAnchors(props.children, found);
  }
  return found;
}

/* MdImage renders its <img> inside a fragment, so walk the rendered tree for
   the first element carrying an `alt` prop. */
function findImg(node: unknown): ReactElement<ImgProps> | null {
  for (const child of Children.toArray(node as ReturnType<typeof md>)) {
    if (!isValidElement(child)) continue;
    const props = child.props as ImgProps & { children?: unknown };
    if (typeof props.src === "string" && "alt" in props) return child as ReactElement<ImgProps>;
    const nested = findImg(props.children);
    if (nested) return nested;
  }
  return null;
}

describe("feed markdown links", () => {
  test("hands local links to the Anchor with their raw spelling", () => {
    /* The Anchor decides at render time: artifact extensions (like this .tsx)
       open the in-app preview (#875), transcripts keep the `#f=` deep link —
       see artifactAnchor.dom.test.tsx for the rendered behavior of both. */
    const link = findAnchor(md("see [markdown.tsx](~/app/src/components/feed/markdown.tsx:57)"));
    expect(link.props.href).toBe("~/app/src/components/feed/markdown.tsx:57");
    expect(link.props.label).toBe("markdown.tsx");
  });

  test("keeps external markdown links clickable", () => {
    const link = findAnchor(md("[docs](https://example.com/docs)"));
    expect(link.props.href).toBe("https://example.com/docs");
    expect(link.props.label).toBe("docs");
  });

  /* The reported defect: an agent's release note writes its links inside bold,
     and the bold alternative used to swallow the whole construct and print it
     as text — brackets, parens and all. */
  test("a link wrapped in bold is still a link", () => {
    const [link] = collectAnchors(md("- **[#2722](https://example.com/acme/widgets/pull/2722)** — merged"));
    expect(link).toBeDefined();
    expect(link.props.href).toBe("https://example.com/acme/widgets/pull/2722");
    expect(link.props.label).toBe("#2722");
  });

  test("a bare URL inside bold is still a link", () => {
    const [link] = collectAnchors(md("**see https://example.com/acme/widgets/issues/7**"));
    expect(link).toBeDefined();
    expect(link.props.href).toBe("https://example.com/acme/widgets/issues/7");
  });

  test("bold around a link keeps the label bold", () => {
    const rendered = md("**[#2722](https://example.com/acme/widgets/pull/2722)**");
    const bold = Children.toArray(rendered).find(
      (node): node is ReactElement<{ children?: unknown }> => isValidElement(node) && node.type === "b",
    );
    expect(bold).toBeDefined();
    expect(collectAnchors(bold!.props.children).length).toBe(1);
  });

  /* The Anchor unescapes `\(`/`\)` at render (see artifactAnchor.dom.test.tsx
     for the resolved href); what matters here is that the target is not cut at
     the first escaped paren. */
  test("an escaped paren stays inside the URL", () => {
    const link = findAnchor(md("see [the page](https://example.com/acme/widgets/wiki/Home_\\(draft\\)) now"));
    expect(link.props.href).toBe("https://example.com/acme/widgets/wiki/Home_\\(draft\\)");
    expect(link.props.label).toBe("the page");
  });

  test("an image wrapped in bold still embeds instead of linking", () => {
    const rendered = md("**![shot](https://example.com/a.png)**");
    expect(findImg(rendered)).not.toBeNull();
    expect(collectAnchors(rendered).length).toBe(0);
  });
});

describe("feed markdown images", () => {
  test("embeds image markdown instead of rendering a link", () => {
    const rendered = md("![Admins screen](~/Projects/app/shot.png)");
    const img = findImg(rendered);
    expect(img).not.toBeNull();
    expect(img!.props.alt).toBe("Admins screen");
    expect(img!.props.src).toBe("~/Projects/app/shot.png");
    expect(() => findAnchor(rendered)).toThrow();
  });

  test("embeds remote image markdown", () => {
    const img = findImg(md("![shot](https://example.com/a.png)"));
    expect(img).not.toBeNull();
    expect(img!.props.src).toBe("https://example.com/a.png");
  });
});

describe("feed markdown lists", () => {
  const html = (text: string) => renderToStaticMarkup(<>{mdBlocks(text)}</>);

  test("renders a dash, star or plus item as a bullet row without the literal marker", () => {
    const out = html("Steps:\n- first\n* second\n+ third");
    expect(out).not.toContain("- first");
    expect(out).not.toContain("* second");
    expect(out.match(/•/g)).toHaveLength(3);
    expect(out).toContain("first");
    expect(out).toContain("third");
  });

  test("indents a nested item and keeps ordinary lines as text", () => {
    const out = html("- top\n    - nested\n---\n**bold** line");
    expect(out).toContain("margin-left:2rem");
    expect(out).toContain("---");
  });

  test("the streaming machine settles on the same markup as the one-shot pass", () => {
    const text = "Plan:\n- one\n- two\n\ndone";
    const state = createMdStream();
    advanceMdStream(state, text.slice(0, 12), true);
    const settled = renderToStaticMarkup(<>{advanceMdStream(state, text, false)}</>);
    expect(settled).toBe(html(text));
  });
});


test("inline code preserves embedded backticks with a longer delimiter", () => {
  for (const [source, expected] of [["``a`b``", "a`b"], ["```a``b```", "a``b"], ["`` ` ``", "`"]]) {
    const html = renderToStaticMarkup(<>{md(source)}</>);
    expect(html).toContain(`>${expected}</span>`);
  }
});

test("an unequal or unclosed backtick run stays literal text", () => {
  for (const source of ["``abc`", "`abc``", "```abc``", "`abc", "abc`", "`a``", "x `` y"]) {
    const html = renderToStaticMarkup(<>{md(source)}</>);
    expect(html).toBe(source);
    expect(html).not.toContain("cursor-copy");
  }
  /* A matched pair beside a stray run is still code, and the stray run stays literal. */
  expect(renderToStaticMarkup(<>{md("`` `a` ")}</>)).toMatch(/^`` <span[^>]*>a<\/span> $/);
});
