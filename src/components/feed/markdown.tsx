"use client";


import { createContext, Fragment, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";

import { classifyArtifact } from "@/lib/artifact/classify";

import { artifactContentUrl, type FileGrant } from "@/components/preview/artifactResource";
import { openArtifactPreview } from "@/components/preview/previewBus";
import { resolveLink, resolveRelative, type FileLinkTarget } from "@/lib/artifact/linkTarget";


import { getLocale } from "@/lib/i18n";

import { CopyButton, copyText } from "./CopyButton";
import { LocalFilesContext, useFileGrant } from "./fileGrant";
import { useHighlighted } from "./highlight";
import { Lightbox } from "./Lightbox";
import { ACTION_ANCHOR, ACTION_GUTTER, MESSAGE_ACTION } from "./actionStyles";
import { tr } from "./parse";
import type { VisualCall } from "@/lib/visual/tool";
import { componentLanguage, COMPONENTS_PER_MESSAGE, componentSpans, FENCE_CLOSE_RE, FENCE_OPEN_RE, unitIsReview, type ComponentFailure, type ComponentLanguage } from "@/lib/visual/componentSpans";
import { ComponentBlock, ComponentSource, OpenComponentBox } from "./visual/registry";
import { edgeFade, type ScrollEdges } from "./visual/scrollEdges";

/* A link/image target: one unbroken run, in which a backslash escapes the
   character after it — the spelling agents use for parens inside a URL
   (`…/Home_\(draft\)`), which a bare `[^)\s]+` would cut at the first `)`.
   The two branches are disjoint (the second excludes the backslash), so a
   target that never closes fails linearly instead of backtracking. */
const MD_URL = String.raw`(?:\\.|[^)\s\\])+`;
const MD_IMAGE = String.raw`!\[[^\]]*\]\(${MD_URL}\)`;
const MD_LINK = String.raw`\[[^\]]+\]\(${MD_URL}\)`;

/* Image markdown wins over the link pattern, so `![alt](url)` embeds instead
   of leaking a literal «!» and a link. Bold comes before the link only so a
   `**…**` run keeps its emphasis: its body goes back through this same pass
   (see `md`), so a link inside bold is still a link. */
const MD_INLINE_RE = new RegExp(
  `(${MD_IMAGE}|(?<!\`)(\`+)(?!\`)[^\n]*?(?<!\`)\\2(?!\`)|\\*\\*[^*]+\\*\\*|${MD_LINK}|https?://[^\\s<>"')\\]]+)`,
  "g",
);
/* Keep only whole tokens: the delimiter capture is for its backreference,
   not another rendered piece. Like a split on one capture group, plain text
   sits at even indices and matched tokens at odd ones. */
function inlineParts(text: string): string[] {
  const parts: string[] = [];
  let end = 0;
  for (const match of text.matchAll(MD_INLINE_RE)) {
    parts.push(text.slice(end, match.index), match[0]);
    end = match.index! + match[0].length;
  }
  parts.push(text.slice(end));
  return parts;
}

const IMAGE_LINE_RE = new RegExp(String.raw`^\s*!\[([^\]]*)\]\((${MD_URL})\)\s*$`);
const IMAGE_PART_RE = new RegExp(String.raw`^!\[([^\]]*)\]\((${MD_URL})\)$`);
const LINK_PART_RE = new RegExp(String.raw`^\[([^\]]+)\]\((${MD_URL})\)$`);

/* Inline monospace chip that copies itself on click. A span, not a button:
   it keeps text flow and selection intact, and inside a <summary> a button
   would fight the collapsible toggle. */
function InlineCode({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);
  return (
    <span
      title={copied ? tr("common.copied") : tr("common.clickToCopy")}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void copyText(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          if (timer.current !== null) window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1_400);
        });
      }}
      className={`cursor-copy rounded-md px-1.5 py-0.5 font-mono ${copied ? "bg-success/15 text-success" : "bg-sunken"}`}
    >
      {text}
    </span>
  );
}

/* Fenced block with a copy control parked in its own right gutter — legible at
   rest on every pointer, and never on top of the first line. A `lang` hint
   lazily upgrades the body to highlight.js output on first paint (see
   useHighlighted); until the chunk resolves — or when the language is unknown —
   it stays plain monospace, so nothing blocks or flashes.

   The block owns its copy control, so an embedder renders none of its own —
   `copyLabel` lets it name what the block actually holds (an expanded tool
   output says "copy output", not "copy code"). */
export function CodeBlock({ code, lang, copyLabel, wrap = false }: { code: string; lang?: string | null; copyLabel?: string;
  /** Long lines wrap. A line that scrolls sideways runs under the copy
      control, whose gutter belongs to the box; a wrapped line never reaches it. */
  wrap?: boolean }) {
  const highlighted = useHighlighted(code, lang);
  const flow = wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "overflow-x-auto";
  return (
    <div className="group/code relative my-1.5 max-w-full">
      {highlighted ? (
        <pre
          className={`hljs max-w-full ${flow} rounded-[10px] border border-border bg-canvas py-2 pl-3 font-mono text-[11.5px] ${ACTION_GUTTER}`}
          dangerouslySetInnerHTML={{ __html: highlighted }}
        />
      ) : (
        <pre className={`max-w-full ${flow} rounded-[10px] border border-border bg-canvas py-2 pl-3 font-mono text-[11.5px] ${ACTION_GUTTER}`}>{code}</pre>
      )}
      {/* Issue #698: the control keeps its own gutter (`ACTION_GUTTER`, sized
          for the 44px coarse-pointer button) instead of floating over the first
          lines of code, and it is legible without a hover. */}
      <CopyButton
        text={code}
        label={copyLabel ?? tr("feed.copyCode")}
        className={`${ACTION_ANCHOR} ${MESSAGE_ACTION} group-hover/code:opacity-100`}
      />
    </div>
  );
}

// Prefer word boundaries in labels; an unbroken URL or path can still fit the feed.
const ANCHOR_CLASS = "[word-break:normal] [overflow-wrap:anywhere] text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent";

/**
 * Set by a surface that renders a whole document (the file preview): links
 * and images written relative to the document resolve against its directory,
 * and `#heading` links scroll within it instead of touching the location.
 * The feed renders without it, so a chat message keeps its own semantics.
 */
export interface MdDocumentScope {
  baseDir: string;
  scrollToAnchor: (anchor: string) => void;
}

export const MdDocumentContext = createContext<MdDocumentScope | null>(null);

/** Exact native conversation CWD. Identifies the source; grants no file access.
    Scope only native assistant prose so foreign cards cannot inherit it. */
export const MdMessageSourceContext = createContext<string | null>(null);

function viewerHosts(): string[] {
  return typeof window === "undefined" ? [] : [window.location.host];
}

/** A link to a local file: its href names the resource route so copy and
    middle-click keep working, and a plain click opens the in-app preview —
    same-document, no navigation, no history entry. The resolved target
    travels to the preview with the spelling, so the preview never re-reads
    the link without the host context it was resolved with. */
function FileAnchor({ spelled, target, title, label }: { spelled: string; target: FileLinkTarget; title: string; label: ReactNode }) {
  const grant = useFileGrant();
  return (
    <a
      href={artifactContentUrl(target.path, { grant })}
      title={title}
      data-file-link
      className={ANCHOR_CLASS}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        openArtifactPreview(spelled, target, { grant });
      }}
    >
      {label}
    </a>
  );
}

function Anchor({ href: raw, label }: { href: string; label: string }) {
  const scope = useContext(MdDocumentContext);
  const sourceCwd = useContext(MdMessageSourceContext);
  const localFiles = useContext(LocalFilesContext);
  const href = raw.replace(/\\([()])/g, "$1");
  if (scope && href.startsWith("#") && !/^#[acfp]=/.test(href)) {
    return (
      <a
        href={href}
        className={ANCHOR_CLASS}
        onClick={(event) => {
          event.preventDefault();
          scope.scrollToAnchor(decodeURIComponent(href.slice(1)));
        }}
      >
        {label}
      </a>
    );
  }
  const direct = resolveLink(href, { viewerHosts: viewerHosts() });
  let relative = scope && !direct ? resolveRelative(scope.baseDir, href) : null;
  if (!scope && !direct && sourceCwd && /^(?:\/|~\/)/.test(sourceCwd) && !href.includes("?")) {
    const candidate = resolveRelative(sourceCwd, href);
    const resolved = candidate ? resolveLink(candidate) : null;
    if (resolved?.kind === "file" && classifyArtifact(resolved.path)) relative = candidate;
  }
  /* One resolver for every link shape agents write (see linkTarget.ts): a
     viewer URL or bare hash, `#f=` naming a transcript or any other file, an
     encoded or literal anchor, `:line` suffixes, file:// and plain paths. */
  const target = direct ?? (relative ? resolveLink(relative) : null);
  const external = /^https?:\/\//.test(href);
  const opensFile = target?.kind === "file" || target?.kind === "viewer" && target.hash.startsWith("#f=");
  if (!localFiles && (opensFile || !target && !external)) {
    return <span title={href} data-foreign-path="">{label}</span>;
  }
  if (target?.kind === "file") {
    return <FileAnchor spelled={relative ?? href} target={target} title={href} label={label} />;
  }
  if (target?.kind === "viewer") {
    /* The conversation router owns these; it intercepts the in-app hash. */
    return (
      <a href={target.hash} title={href} className={ANCHOR_CLASS}>
        {label}
      </a>
    );
  }
  return (
    <a
      href={href}
      target={external ? "_blank" : undefined}
      rel={external ? "noreferrer" : undefined}
      title={href}
      className={ANCHOR_CLASS}
    >
      {label}
    </a>
  );
}

/* Where an image's bytes come from: http(s)/data URIs load straight; a local
   path (or file:// URL, as agents emit) streams through /api/image. Inside a
   previewed document a path resolves against the document's directory and
   loads through the preview's own file route, which serves SVG inertly.
   `grant` names the task the feed or document shows its files for. */
function imageSrc(raw: string, scope: MdDocumentScope | null, grant: FileGrant | null = null): string {
  const url = raw.replace(/\\([()])/g, "$1");
  if (/^(?:https?:)?\/\//.test(url) || url.startsWith("data:")) return url;
  if (scope) {
    const target = resolveLink(resolveRelative(scope.baseDir, url) ?? url);
    if (target?.kind === "file") return artifactContentUrl(target.path, { grant });
  }
  const local = url.replace(/^file:\/\//, "");
  return `/api/image?path=${encodeURIComponent(local)}${grant ? `&taskId=${encodeURIComponent(grant.taskId)}` : ""}`;
}

/* What stands where a picture's bytes never loaded: a frame that says so and
   names the picture, so a report with a lost screenshot reads as one. The
   name stays a link to the place the text gave. */
function MissingPicture({ alt, src }: { alt: string; src: string }) {
  return (
    <span
      role="img"
      aria-label={`${tr("feed.pictureMissing")}: ${alt || src}`}
      data-picture-missing=""
      className="my-1 inline-flex max-w-full flex-col gap-0.5 rounded-[10px] border border-dashed border-border px-2.5 py-1.5 align-top text-[12px] text-muted"
    >
      <span>{tr("feed.pictureMissing")}</span>
      <span className="break-all"><Anchor href={src} label={alt || src} /></span>
    </span>
  );
}

/* Inline embedded image: a capped thumbnail that opens the full-size lightbox
   on click. When the bytes never load it becomes a frame that says the picture
   is not available. `at` is its place among the pictures its feed row draws. */
function MdImage({ alt, src, at }: { alt: string; src: string; at?: number }) {
  const [full, setFull] = useState(false);
  const resolved = imageSrc(src, useContext(MdDocumentContext), useFileGrant());
  /* A failure belongs to the address that failed: the same picture asked
     for a task that shows it loads again. */
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const localFiles = useContext(LocalFilesContext);
  if (!localFiles) return <span title={src} data-foreign-path="">[{alt || src}]</span>;
  if (failedFor === resolved) return <MissingPicture alt={alt} src={src} />;
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element -- arbitrary local/remote src, next/image cannot serve it */}
      <img
        src={resolved}
        alt={alt}
        title={alt || undefined}
        loading="lazy"
        onClick={() => setFull(true)}
        onError={() => setFailedFor(resolved)}
        className="my-1 max-h-[240px] max-w-full cursor-zoom-in rounded-[10px] border border-border align-top"
      />
      {full ? <Lightbox src={resolved} alt={alt} caption={alt || undefined} at={at} onClose={() => setFull(false)} /> : null}
    </>
  );
}

/* Counts the pictures a text draws as it draws them, so each one knows its
   place when a row shows the same picture twice. */
type Drawn = { next: number };

/* The pictures `mdBlocks` draws for a feed text, in the order it draws them
   and with the source each one loads from, read without rendering: fenced
   code is skipped, and every other line goes through the same inline split. */
export function mdImages(text: string, grant: FileGrant | null = null): { alt: string; src: string }[] {
  const found: { alt: string; src: string }[] = [];
  if (!text.includes("![")) return found;
  const inline = (part: string) => {
    for (const piece of inlineParts(part)) {
      if (piece.startsWith("**") && piece.endsWith("**")) inline(piece.slice(2, -2));
      const image = piece.match(IMAGE_PART_RE);
      if (image) found.push({ alt: image[1], src: imageSrc(image[2], null, grant) });
    }
  };
  let fenced = false;
  for (const line of text.split("\n")) {
    if (fenced) fenced = !FENCE_CLOSE_RE.test(line);
    else if (FENCE_OPEN_RE.test(line)) fenced = true;
    else inline(line);
  }
  return found;
}

/* Where each of a row's texts starts counting its pictures, for a row that
   draws several texts one after another. */
export function mdImageStarts(texts: readonly string[]): number[] {
  let next = 0;
  return texts.map((text) => {
    const first = next;
    next += mdImages(text).length;
    return first;
  });
}

/* A run of image-only lines flows as a wrapping thumbnail row (a contact sheet
   of screenshots reads far better side by side than stacked). */
export function MdImageRow({ images }: { images: { alt: string; src: string; at?: number }[] }) {
  return (
    <div className="my-1.5 flex flex-wrap items-start gap-2">
      {images.map((image, i) => (
        <MdImage key={i} alt={image.alt} src={image.src} at={image.at} />
      ))}
    </div>
  );
}

export function md(text: string, drawn: Drawn = { next: 0 }): ReactNode {
  const parts = inlineParts(text);
  return parts.map((part, i) => {
    if (!part) return null;
    /* Only a matched token is code: its runs are equal by the backreference.
       Plain text with a stray or unequal run stays literal. */
    if (i % 2 === 1 && part.startsWith("`")) {
      const delimiter = part.match(/^`+/)![0].length;
      const content = part.slice(delimiter, -delimiter);
      const value = content.startsWith(" ") && content.endsWith(" ") && content.trim() ? content.slice(1, -1) : content;
      return <InlineCode key={i} text={value} />;
    }
    /* A bold run is emphasis around markdown, not a leaf: its body goes back
       through the pass, so `**[#12](https://…)**` — how an agent writes a
       release note — renders as a bold LINK instead of literal brackets. The
       body cannot contain another `**` (the alternative is `[^*]+`), so this
       recurses exactly once. */
    if (part.startsWith("**") && part.endsWith("**")) return <b key={i}>{md(part.slice(2, -2), drawn)}</b>;
    const image = part.match(IMAGE_PART_RE);
    if (image) return <MdImage key={i} alt={image[1]} src={image[2]} at={drawn.next++} />;
    const linked = part.match(LINK_PART_RE);
    if (linked) {
      return <Anchor key={i} href={linked[2]} label={linked[1]} />;
    }
    if (/^https?:\/\//.test(part)) {
      /* Bare URLs in prose often carry sentence punctuation; keep it as text. */
      const href = part.replace(/[.,;:!?…»)]+$/, "");
      const tail = part.slice(href.length);
      const label = href.length > 72 ? href.slice(0, 69) + "…" : href;
      return (
        <span key={i}>
          <Anchor href={href} label={label} />
          {tail}
        </span>
      );
    }
    return part;
  });
}

const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TABLE_SEP_CELL_RE = /^:?-{1,}:?$/;

/* A document's table keeps each cell at its content's width, up to a readable
   measure, and scrolls sideways inside its own box; left to the table
   algorithm on a phone, every cell collapsed to one word per line. */
function DocumentCell({ children }: { children: ReactNode }) {
  return <div className="w-max max-w-[36ch]">{children}</div>;
}

/** A cell this short is always under that measure: it needs no box of its own, and a long conversation has thousands. */
const SHORT_CELL = 24;

/** Above this many rows a table renders unsorted, as today: sort cost per click. */
const SORTABLE_ROWS = 500;

/* What a cell sorts by: its text without the inline Markdown around it. */
function cellText(cell: string): string {
  return cell.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "").trim();
}

function cellNumber(text: string): number | null {
  const bare = text.replace(/[\s\u00a0$€£₴%]/g, "").replace(/−/g, "-");
  if (/^[-+]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(bare)) return Number(bare.replace(/,/g, ""));
  if (/^[-+]?\d+(?:[.,]\d+)?$/.test(bare)) return Number(bare.replace(",", "."));
  return null;
}

function cellDate(text: string): number | null {
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/);
  if (iso) return Date.UTC(+iso[1], +iso[2] - 1, +iso[3], +(iso[4] ?? 0), +(iso[5] ?? 0));
  const dotted = text.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:,? (\d{2}):(\d{2}))?$/);
  if (dotted) return Date.UTC(+dotted[3], +dotted[2] - 1, +dotted[1], +(dotted[4] ?? 0), +(dotted[5] ?? 0));
  return null;
}

/** Row order for one column: numbers or dates when every cell parses as one, text otherwise. Whole rows move. */
export function sortedRowOrder(body: string[][], column: number, direction: "asc" | "desc", locale: string): number[] {
  const texts = body.map((row) => cellText(row[column] ?? ""));
  const filled = texts.filter(Boolean);
  const numbers = filled.length > 0 && filled.every((text) => cellNumber(text) !== null);
  const dates = !numbers && filled.length > 0 && filled.every((text) => cellDate(text) !== null);
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const sign = direction === "asc" ? 1 : -1;
  return body.map((_, index) => index).sort((a, b) => {
    /* An empty cell goes last in either direction. */
    if (!texts[a] || !texts[b]) return texts[a] ? -1 : texts[b] ? 1 : a - b;
    const order = numbers ? cellNumber(texts[a])! - cellNumber(texts[b])!
      : dates ? cellDate(texts[a])! - cellDate(texts[b])!
        : collator.compare(texts[a], texts[b]);
    return order ? sign * order : a - b;
  });
}

interface TableEdges extends ScrollEdges {
  /** The table is wider than its box. */
  overflows: boolean;
  /** How many of its columns are not whole in it. */
  hidden: number;
}
/** A table at most this much wider than its box is tried with its cells wrapped; a wider one keeps whole lines and scrolls. */
const WRAP_UP_TO = 1.45;

/** Sets a table's cells to wrap when only their one-line width keeps the last columns out of sight. Read with the layout already done, before it is painted. */
function wrapTable(element: HTMLElement): void {
  element.removeAttribute("data-md-table-wrapped");
  element.style.removeProperty("--md-table-end");
  const box = element.clientWidth;
  if (element.scrollWidth <= box + 1 || element.scrollWidth > box * WRAP_UP_TO) return;
  element.setAttribute("data-md-table-wrapped", "");
  if (element.scrollWidth > box + 1) element.removeAttribute("data-md-table-wrapped");
}

const WHOLE_TABLE: TableEdges = { overflows: false, hidden: 0, start: false, end: false };

/* What of a sortable table its box hides, kept current as it scrolls and resizes. */
function useTableEdges(watch: unknown, enabled: boolean): { ref: RefObject<HTMLDivElement | null>; edges: TableEdges } {
  const ref = useRef<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState<TableEdges>(WHOLE_TABLE);
  useEffect(() => {
    const element = ref.current;
    if (!element || !enabled || typeof ResizeObserver === "undefined") return;
    const read = () => {
      const heads = [...element.querySelectorAll<HTMLElement>("thead th")];
      const spare = parseFloat(element.style.getPropertyValue("--md-table-end")) || 0;
      const over = element.scrollWidth - spare - element.clientWidth;
      const overflows = over > 1;
      /* The box comes to rest where a column begins right after the pinned one,
         so no column is seen as a slice beside it. Its far end is such a place
         too: the last column takes the room that is missing. */
      const first = heads[0]?.offsetWidth ?? 0;
      const starts = heads.slice(1).map((cell) => cell.offsetLeft - first);
      const last = overflows ? starts.find((start) => start >= over) ?? over : 0;
      const end = overflows ? Math.max(0, last - over) : 0;
      if (Math.abs(end - spare) > 0.5) element.style.setProperty("--md-table-end", `${end}px`);
      element.style.scrollPaddingLeft = overflows ? `${first}px` : "";
      const right = element.scrollLeft + element.clientWidth + 1;
      let hidden = 0;
      if (overflows) for (const [at, cell] of heads.entries()) if (cell.offsetLeft + cell.offsetWidth - (at === heads.length - 1 ? spare : 0) > right) hidden++;
      const next = { overflows, hidden, start: element.scrollLeft > 1, end: right < element.scrollWidth };
      setEdges((now) => (now.overflows === overflows && now.hidden === hidden && now.start === next.start && now.end === next.end ? now : next));
    };
    element.addEventListener("scroll", read, { passive: true });
    /* It also reads once as it starts, with the layout already done. The
       cells wrap or not by the box's width alone, so what wrapping does to
       the table is never a reason to ask again. */
    let box = -1;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth !== box) { box = element.clientWidth; wrapTable(element); }
      read();
    });
    observer.observe(element);
    /* The columns too: the first can widen while the table keeps its width. */
    for (const child of element.querySelectorAll("table, thead th")) observer.observe(child);
    return () => { element.removeEventListener("scroll", read); observer.disconnect(); };
  }, [watch, enabled]);
  return { ref, edges };
}

/** A row's cells. `\\|` is a bar inside one. */
function tableCells(row: string): string[] {
  const bars = row.includes("\\|");
  const cells = (bars ? row.replaceAll("\\|", "\0") : row).trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.map((cell) => (bars ? cell.replaceAll("\0", "|") : cell).trim());
}

export function MdTable({ rows, document = false, first = 0, sortable = false }: { rows: string[]; document?: boolean; first?: number; sortable?: boolean }) {
  const drawn = { next: first };
  const parsed = rows.map(tableCells);
  const hasHeader = parsed.length > 1 && parsed[1].every((cell) => TABLE_SEP_CELL_RE.test(cell));
  const head = hasHeader ? parsed[0] : null;
  const unsorted = hasHeader ? parsed.slice(2) : parsed;
  const [sort, setSort] = useState<{ column: number; direction: "asc" | "desc" } | null>(null);
  /* Sortable when there is a header row and every body row has as many cells
     as the header; anything else renders as today, with no sort control. */
  const canSort = sortable && head !== null && unsorted.length > 1 && unsorted.length <= SORTABLE_ROWS
    && unsorted.every((row) => row.length === head.length);
  const active = canSort && sort && sort.column < head.length ? sort : null;
  const body = active ? sortedRowOrder(unsorted, active.column, active.direction, getLocale()).map((index) => unsorted[index]) : unsorted;
  /* A sortable table is read by column, so each cell keeps its content's
     width up to a readable measure and the table scrolls sideways in its own
     box, as a document's table does. */
  const wide = document || canSort;
  /* A sortable table that is wider than the feed keeps its first column in
     place while the rest scrolls under it, so a row never loses its name, and
     fades at the edge it hides columns behind (`timeline.css`). Cells carry
     their own borders here: a collapsed border stays behind when its cell is
     pinned. */
  const { ref: scroller, edges } = useTableEdges(`${rows.length}:${head?.length ?? 0}:${sort?.column}:${sort?.direction}`, canSort);
  const table = (
    <div
      ref={scroller}
      className={`${canSort ? "" : "my-1.5 "}max-w-full overflow-x-auto`}
      data-md-table-sortable={canSort ? "" : undefined}
      data-md-table-more={canSort && edges.end ? "" : undefined}
      data-md-table-moved={canSort && edges.start ? "" : undefined}
      style={canSort ? edgeFade({ start: false, end: edges.end }) : undefined}
    >
      <table className={`${canSort ? "border-separate border-spacing-0" : "border-collapse"} text-[12.5px] ${wide ? "[overflow-wrap:normal]" : ""}`}>
        {head ? (
          <thead>
            <tr>
              {head.map((cell, i) => {
                const direction = active?.column === i ? active.direction : null;
                return (
                  <th
                    key={i}
                    aria-sort={canSort ? (direction === "asc" ? "ascending" : direction === "desc" ? "descending" : "none") : undefined}
                    className="border border-border bg-sunken px-2.5 py-1 text-left font-semibold"
                  >
                    {canSort ? (
                      <button
                        type="button"
                        data-md-table-sort={i}
                        title={tr(direction === "asc" ? "visual.table.sortDescending" : direction === "desc" ? "visual.table.sortClear" : "visual.table.sortAscending")}
                        onClick={() => setSort(direction === null ? { column: i, direction: "asc" } : direction === "asc" ? { column: i, direction: "desc" } : null)}
                        data-sorted={direction ?? undefined}
                        className="tl-sort"
                      >
                        <span>{md(cell, drawn)}</span>
                      </button>
                    ) : document ? <DocumentCell>{md(cell, drawn)}</DocumentCell> : md(cell, drawn)}
                  </th>
                );
              })}
            </tr>
          </thead>
        ) : null}
        <tbody>
          {body.map((row, i) => (
            <tr key={i}>
              {row.map((cell, j) => {
                const short = canSort && cell.length <= SHORT_CELL && !cell.includes("![");
                return (
                  <td key={j} className={`border border-border px-2.5 py-1 align-top ${short ? "whitespace-nowrap" : ""}`}>
                    {wide && !short ? <DocumentCell>{md(cell, drawn)}</DocumentCell> : md(cell, drawn)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  if (!canSort) return table;
  /* A table wider than the feed says so in words above it, with how many
     columns are not whole; the row stays while it scrolls, so nothing moves
     when the last column comes into view. */
  return (
    <div data-md-table="" className="tl-fig">
      {edges.overflows ? (
        <div data-md-table-hint={edges.hidden} className="tl-fig-note pb-1">
          {edges.hidden > 0 ? tr("visual.table.moreColumns", { count: edges.hidden }) : tr("visual.table.scrolls")}
        </div>
      ) : null}
      {table}
    </div>
  );
}

/** What a caller turns on. `components` is the visual registry and table
    sorting: only an assistant's own answer rows set it, so a `chart` fence in
    an operator message, a card, a file preview or tool output stays code. */
export interface MdOptions {
  components?: boolean;
}

/* A registered fence as a code block. Its lines wrap: a chart's body is
   usually one long line, and the copy control must stay clear of it. */
function componentRaw(lang: ComponentLanguage, code: string): ReactNode {
  return <CodeBlock code={code} lang={lang === "mermaid" ? null : "json"} wrap />;
}

/* A registered fence that is not drawn, on a surface where it could have
   been: one line that says why, with its source behind a press. */
function componentFailed(lang: ComponentLanguage, code: string, cause: ComponentFailure, key?: string): ReactNode {
  return <ComponentSource key={key} lang={lang} cause={cause}>{componentRaw(lang, code)}</ComponentSource>;
}

/* A registered fence drawn by the registry. */
function componentNode(key: string, lang: ComponentLanguage, code: string): ReactNode {
  return <ComponentBlock key={key} lang={lang} code={code} raw={componentRaw(lang, code)} failed={(cause) => componentFailed(lang, code, cause)} />;
}

/** A figure an agent showed with a call: the component a block with the same
    body draws. A diagram and a table carry no title, so theirs stands above. */
export function VisualFigure({ visual: { kind, title, source } }: { visual: VisualCall }): ReactNode {
  const figure = kind === "table" ? <MdTable rows={source.split("\n")} sortable /> : componentNode("v", kind, source);
  return title && (kind === "table" || kind === "mermaid") ? <><div className="tl-fig-title" data-visual-title="">{title}</div>{figure}</> : figure;
}

/* A fence drawn as code, on either pass. `cause` is set where the registry is
   on and the block would have been a component: it was cut off by the end of
   its message, or it is past the cap. Everywhere else (an operator's message,
   a review card, a file preview) a registered language is plain code. */
function fenceCode(key: string, openingLine: string, lang: string | null, code: string, cause: ComponentFailure | null = null): ReactNode {
  const component = componentLanguage(openingLine);
  if (component && cause) return componentFailed(component, code, cause, key);
  return component ? <CodeBlock key={key} code={code} lang={component === "mermaid" ? null : "json"} /> : <CodeBlock key={key} code={code} lang={lang} />;
}

/* The opening fence's info string (```ts, ```python, …) is the language hint
   highlight.js resolves; fence-only names like `python`/`shell` have no
   file-extension equivalent, so this is their only entry point. */
function fenceLang(line: string): string | null {
  return line.match(/^\s*```+\s*([A-Za-z0-9+#_-]+)/)?.[1] ?? null;
}

/* A bullet item: optional indent, one of - * +, then a space and its text. */
const BULLET_RE = /^([ \t]*)[-*+]\s+(\S.*)$/;

/* One line that is not part of a multi-line block: a styled heading or
   blockquote, otherwise the inline pass. */
function lineNode(line: string, key: number | string, drawn?: Drawn): ReactNode {
  const heading = line.match(/^#{1,6}\s+(.*)$/);
  if (heading) {
    return (
      <span key={key} className="text-[14px] font-bold">
        {md(heading[1], drawn)}
      </span>
    );
  }
  const bullet = line.match(BULLET_RE);
  if (bullet) {
    /* Inline-level, so the pending newline after it stays a line break and
       the streaming machine settles on the same nodes; the marker sits in its
       own column so a wrapped item hangs under its text. */
    const depth = Math.min(Math.floor(bullet[1].replace(/\t/g, "    ").length / 2), 4);
    return (
      <span key={key} className="inline-flex max-w-full items-baseline gap-1.5" style={depth ? { marginLeft: `${depth}rem` } : undefined}>
        <span aria-hidden="true" className="shrink-0 text-muted">•</span>
        <span className="min-w-0">{md(bullet[2], drawn)}</span>
      </span>
    );
  }
  const quote = line.match(/^>\s?(.*)$/);
  if (quote) {
    return (
      <span key={key} className="border-l-2 border-border pl-2 text-muted">
        {md(quote[1], drawn)}
      </span>
    );
  }
  return <Fragment key={key}>{md(line, drawn)}</Fragment>;
}

/* Block-level pass for whole prose messages rendered inside whitespace-pre-wrap:
   newlines survive as text; tables group into real <table>, headings and
   blockquotes are styled per line, everything else goes through the inline pass.
   This is the settled rendering — the one a transcript row shows and the one
   the streaming machine below has to arrive at exactly. A block keeps its own
   distance, so blank lines after one (or before the first word) add nothing;
   both renderings drop them. `first` counts the
   pictures the row drew before this text. */
export function mdBlocks(text: string, first = 0, options: MdOptions = {}): ReactNode {
  const lines = text.split("\n");
  const out: ReactNode[] = [];
  const drawn = { next: first };
  /* The one scanner both passes share: the closed, registered fences of this
     text unit, by the line their opening fence is on. */
  const components = options.components ? new Map(componentSpans(text).map((span) => [span.line, span])) : null;
  /* Asked once, and only for a text that holds a registered fence with no span. */
  let review: boolean | null = null;
  let i = 0;
  while (i < lines.length) {
    if (FENCE_OPEN_RE.test(lines[i])) {
      const start = i;
      const lang = fenceLang(lines[i]);
      i++;
      while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i])) i++;
      const code = lines.slice(start + 1, i).join("\n");
      const closed = i < lines.length;
      if (closed) i++;
      if (out[out.length - 1] === "\n") out.pop();
      const span = components?.get(start);
      if (span) {
        out.push(componentNode(`v${start}`, span.lang, span.body));
        continue;
      }
      /* The registry is on and this registered fence is no component: its
         message ended first, or it is past the cap. A review card draws
         nothing from the registry, so its fences are plain code. */
      let cause: ComponentFailure | null = null;
      if (components && componentLanguage(lines[start]) && !(review ??= unitIsReview(text))) cause = closed ? "too-many" : "cut-off";
      out.push(fenceCode(`c${start}`, lines[start], lang, code, cause));
      continue;
    }
    if (TABLE_ROW_RE.test(lines[i])) {
      const start = i;
      while (i < lines.length && TABLE_ROW_RE.test(lines[i])) i++;
      /* The table div is a block element: the pending newline would add an empty row. */
      if (out[out.length - 1] === "\n") out.pop();
      out.push(<MdTable key={`t${start}`} rows={lines.slice(start, i)} first={drawn.next} sortable={Boolean(options.components)} />);
      drawn.next += mdImages(lines.slice(start, i).join("\n")).length;
      continue;
    }
    if (IMAGE_LINE_RE.test(lines[i])) {
      const start = i;
      const images: { alt: string; src: string; at: number }[] = [];
      while (i < lines.length) {
        const m = lines[i].match(IMAGE_LINE_RE);
        if (!m) break;
        images.push({ alt: m[1], src: m[2], at: drawn.next++ });
        i++;
      }
      /* The row is a block element: drop the pending newline before it. */
      if (out[out.length - 1] === "\n") out.pop();
      out.push(<MdImageRow key={`i${start}`} images={images} />);
      continue;
    }
    if (!lines[i].trim() && out[out.length - 1] !== "\n") {
      i++;
      continue;
    }
    out.push(lineNode(lines[i], i, drawn));
    i++;
    if (i < lines.length) out.push("\n");
  }
  return out;
}


/* ---------------------------------------------------------------------------
   Streaming.

   A live turn row re-renders on every delta, so the renderer above cannot just
   be re-run: the message would be re-parsed hundreds of times. The machine
   below consumes a message the way it arrives — one complete line at a time —
   and appends the nodes it produces to a list it never re-walks. A delta only
   ever touches the line still being written and the construct that line is
   inside, so its cost is the delta's, not the accumulated message's.
--------------------------------------------------------------------------- */

/** Nodes per chunk: the ceiling on what one settled line can make React redo. */
const CHUNK = 48;
/** Text kept before the boundary, to PROPOSE where a head-trim moved it to.
    Never evidence on its own — every proposal is verified against the text. */
const ANCHOR = 128;

/* A run of already-rendered nodes. A chunk's element is re-created only when
   its own nodes change, so React skips every untouched chunk on element
   identity alone — it never walks what the message has already shown. */
function MdChunk({ nodes }: { nodes: ReactNode[] }): ReactNode {
  return nodes;
}

interface MdChunk {
  key: number;
  /** Char offset of the chunk's first line, and the separator owed at it —
      a chunk always begins at a line where no construct is open, so this is
      all the context needed to re-parse from here. */
  from: number;
  sep: boolean;
  /** Lines consumed into this chunk, so a trim can recount what survived. */
  lines: number;
  nodes: ReactNode[];
  element: ReactNode;
}

interface MdRegion {
  chunks: MdChunk[];
  keys: number;
}

function newRegion(): MdRegion {
  return { chunks: [], keys: 0 };
}

/** The chunk to append to, cutting a new one when the current is full. Only
    ever called where no construct is open, so a chunk boundary is always a
    point the message can be re-parsed from. */
function chunkFor(region: MdRegion, from: number, sep: boolean): MdChunk {
  const last = region.chunks[region.chunks.length - 1];
  if (last && last.nodes.length < CHUNK) return last;
  const chunk: MdChunk = { key: region.keys++, from, sep, lines: 0, nodes: [], element: null };
  region.chunks.push(chunk);
  return chunk;
}

/** Re-creates the live chunk's element; every frozen chunk keeps its own. */
function seal(region: MdRegion): void {
  const chunk = region.chunks[region.chunks.length - 1];
  chunk.element = <MdChunk key={chunk.key} nodes={chunk.nodes} />;
}

function regionNodes(region: MdRegion): ReactNode[] {
  return region.chunks.map((chunk) => chunk.element);
}

/* The construct currently swallowing lines. It owns exactly one node slot in
   the live chunk, so it can change shape — a row count deciding a table, a
   fence closing — by re-emitting that slot, never by moving anything. */
type MdRun =
  | { kind: "fence"; slot: number; sep: boolean; key: number; lang: string | null; code: string[]; joined: string | null; body: MdRegion; shown: number;
      /** The opening fence line as written. */
      open: string;
      /** A registered language on an eligible stream: the open fence keeps a
          reserved-height box and a closing fence line makes it a component. */
      component: ComponentLanguage | null;
      /** A registered language on a stream that has already drawn its cap of components. */
      capped: boolean }
  | { kind: "table"; slot: number; sep: boolean; key: number; rows: string[]; sortable: boolean }
  | { kind: "images"; slot: number; sep: boolean; key: number; images: { alt: string; src: string }[] };

export interface MdStreamState {
  /** Chars consumed into nodes: the start of the line still being written.
      Everything a delta does begins here. */
  stableChars: number;
  /** Lines consumed into nodes. */
  stableLines: number;
  /** False once a completed message has consumed its final, unterminated line. */
  lineStart: boolean;
  region: MdRegion;
  run: MdRun | null;
  /** A newline owed to the next node, dropped if that node is a block —
      which is how the separator bookkeeping stays local to one append. */
  sep: boolean;
  /** Whether the volatile line is currently being shown as a closing fence. */
  provisional: boolean;
  anchor: string;
  source: string;
  streaming: boolean;
  rendered: ReactNode;
  keys: number;
  /** The visual registry is on for this stream (an assistant's live row). */
  components: boolean;
  /** Components this text has drawn so far; past the cap a block stays code. */
  drawn: number;
  /** The unit reads as a review: it will settle as one review card, drawn
      without the registry, so nothing in it is a component. */
  review: boolean;
  /** A registered fence closed since the review predicate last ran. */
  closedComponent: boolean;
}

export function createMdStream(): MdStreamState {
  return {
    stableChars: 0,
    stableLines: 0,
    lineStart: true,
    region: newRegion(),
    run: null,
    sep: false,
    provisional: false,
    anchor: "",
    source: "",
    streaming: false,
    rendered: null,
    keys: 0,
    components: false,
    drawn: 0,
    review: false,
    closedComponent: false,
  };
}

function resetMdStream(state: MdStreamState): void {
  state.stableChars = 0;
  state.stableLines = 0;
  state.lineStart = true;
  state.region = newRegion();
  state.run = null;
  state.sep = false;
  state.provisional = false;
  state.anchor = "";
  state.drawn = 0;
  state.closedComponent = false;
  state.review = false;
}

/** The table row still being written, with the cells it does not have yet left empty: it stands in its place from its first bar. */
function writtenRow(head: string, line: string): string {
  const cells = tableCells(line);
  while (cells.length < tableCells(head).length) cells.push("");
  return `| ${cells.map((cell) => cell.replaceAll("|", "\\|")).join(" | ")} |`;
}

/** What an open run looks like right now, and whether that is a block element. */
function runNode(run: MdRun, closing: boolean, interrupted = false, tail: string | null = null): { node: ReactNode; block: boolean } {
  if (run.kind === "images") return { node: <MdImageRow key={`i${run.key}`} images={run.images} />, block: true };
  if (run.kind === "table") {
    /* One row cannot say whether it is a header: rendering it as a table now
       would move it into the header when the separator row lands. */
    if (!closing && run.rows.length < 2) return { node: lineNode(run.rows[0], `p${run.key}`), block: false };
    const rows = tail === null ? run.rows : [...run.rows, writtenRow(run.rows[0], tail)];
    return { node: <MdTable key={`t${run.key}`} rows={rows} sortable={run.sortable} />, block: true };
  }
  if (closing) {
    run.joined ??= run.code.join("\n");
    /* A closing fence line was seen: the block is a component. A block that
       ends because the message ended is interrupted and stays code, even when
       its body is valid. */
    if (run.component && !interrupted) return { node: componentNode(`v${run.key}`, run.component, run.joined), block: true };
    const cause: ComponentFailure | null = run.component || run.capped ? (interrupted ? "cut-off" : "too-many") : null;
    return { node: fenceCode(`c${run.key}`, run.open, run.lang, run.joined, cause), block: true };
  }
  if (run.component) {
    /* One line at the component's reserved height: half-written code tells the reader nothing. */
    return { node: <OpenComponentBox key={`o${run.key}`} lang={run.component} />, block: true };
  }
  /* An open fence stays verbatim: its body is code, and a growing <pre> would
     re-run highlight.js on every delta. The lines already written accumulate
     in their own region, so a new one costs one node, not a re-render. */
  return { node: <MdChunk key={`f${run.key}`} nodes={regionNodes(run.body)} />, block: false };
}

/* Re-emits the open run's slot in place. Truncating back to the slot is what
   lets a run change shape without leaving anything behind — and because the
   slot never moves, a block that is already on screen is never remounted. */
function paintRun(state: MdStreamState, closing: boolean, interrupted = false, tail: string | null = null): void {
  const run = state.run!;
  const chunk = state.region.chunks[state.region.chunks.length - 1];
  chunk.nodes.length = run.slot;
  const { node, block } = runNode(run, closing, interrupted, tail);
  if (!block && run.sep) chunk.nodes.push("\n");
  chunk.nodes.push(node);
  state.sep = !block;
  seal(state.region);
}

function closeRun(state: MdStreamState, interrupted = false): void {
  const run = state.run!;
  if (run.kind === "fence" && run.component && !interrupted) {
    state.drawn++;
    state.closedComponent = true;
  }
  paintRun(state, true, interrupted);
  state.run = null;
  state.provisional = false;
}

/** One more verbatim line of an open fence, appended to its own region. */
function pushFenceLine(run: Extract<MdRun, { kind: "fence" }>, line: string, key: number): void {
  if (run.component) return;
  const chunk = chunkFor(run.body, 0, false);
  if (run.shown++ > 0) chunk.nodes.push("\n");
  chunk.nodes.push(<Fragment key={key}>{line}</Fragment>);
  seal(run.body);
}

/** Appends one finished line's node, honouring the owed separator. */
function emitNode(state: MdStreamState, node: ReactNode, block: boolean): void {
  const chunk = state.region.chunks[state.region.chunks.length - 1];
  if (!block && state.sep) chunk.nodes.push("\n");
  chunk.nodes.push(node);
  state.sep = !block;
  seal(state.region);
}

/* Consumes one COMPLETE line — a line whose newline has arrived, so neither its
   text nor (given the run it lands in) its meaning can change again. */
function consume(state: MdStreamState, line: string, from: number): void {
  const run = state.run;
  if (run) {
    /* A line the run swallows belongs to the chunk the run lives in. */
    const held = state.region.chunks[state.region.chunks.length - 1];
    if (run.kind === "fence") {
      held.lines++;
      if (FENCE_CLOSE_RE.test(line)) {
        closeRun(state);
        return;
      }
      run.code.push(line);
      run.joined = null;
      pushFenceLine(run, line, state.keys++);
      paintRun(state, false);
      return;
    }
    if (run.kind === "table" && TABLE_ROW_RE.test(line)) {
      held.lines++;
      run.rows.push(line);
      paintRun(state, false);
      return;
    }
    if (run.kind === "images") {
      const more = line.match(IMAGE_LINE_RE);
      if (more) {
        held.lines++;
        run.images.push({ alt: more[1], src: more[2] });
        paintRun(state, false);
        return;
      }
    }
    /* The run ends here; this line is whatever it is on its own. */
    closeRun(state);
  }
  /* No run is open, so this is a point the message can be re-parsed from: the
     only place a chunk may be cut. */
  const chunk = chunkFor(state.region, from, state.sep);
  chunk.lines++;
  if (FENCE_OPEN_RE.test(line)) {
    state.run = {
      kind: "fence",
      slot: chunk.nodes.length,
      sep: state.sep,
      key: state.keys++,
      lang: fenceLang(line),
      open: line,
      code: [],
      joined: null,
      body: newRegion(),
      shown: 0,
      component: state.components && !state.review && state.drawn < COMPONENTS_PER_MESSAGE ? componentLanguage(line) : null,
      capped: state.components && !state.review && state.drawn >= COMPONENTS_PER_MESSAGE && componentLanguage(line) !== null,
    };
    pushFenceLine(state.run, line, state.keys++);
    paintRun(state, false);
    return;
  }
  if (TABLE_ROW_RE.test(line)) {
    state.run = { kind: "table", slot: chunk.nodes.length, sep: state.sep, key: state.keys++, rows: [line], sortable: state.components && !state.review };
    paintRun(state, false);
    return;
  }
  if (!state.sep && !line.trim()) return;
  const image = line.match(IMAGE_LINE_RE);
  if (image) {
    state.run = {
      kind: "images",
      slot: chunk.nodes.length,
      sep: state.sep,
      key: state.keys++,
      images: [{ alt: image[1], src: image[2] }],
    };
    paintRun(state, false);
    return;
  }
  emitNode(state, lineNode(line, state.keys++), false);
}

/**
 * Whether what has been rendered still describes the head of `text`.
 *
 * This is checked EXACTLY, against the whole text the nodes were built from.
 * A fixed window is not evidence: 128 chars of repeated log lines, boilerplate
 * or a spinner alias trivially, and a message that matched at a stale offset
 * would keep rendering lines it no longer contains — a divergence that grows
 * and never heals. One native comparison per delta is the price, and it is the
 * comparison, not a re-parse: what a reused frame costs stays flat.
 */
function reusable(state: MdStreamState, text: string): boolean {
  if (state.stableChars === 0) return true;
  if (!state.lineStart || text.length < state.source.length) return false;
  /* The boundary is a line start by construction; if it is not, the state is
     not describing this text and nothing may be reused from it. */
  if (text.charCodeAt(state.stableChars - 1) !== 10) return false;
  return text.startsWith(state.source);
}

/**
 * Recovers the shift when the live projection trims a message's head, which it
 * does on EVERY delta once a turn passes its 64 KiB bound — exactly the long
 * answers where re-parsing the whole window per delta hurts most.
 *
 * Chunks the trim reached are dropped and the lines in front of the first
 * survivor are parsed again; everything behind it is context-free (a chunk
 * begins where no construct is open) and is kept as it is. If that head parse
 * ends inside a construct, the trim has changed how the rest reads, and nothing
 * is reused.
 *
 * The anchor only PROPOSES a shift — a window can alias, so the proposal is
 * then verified exactly against the text it claims to describe, and a shift
 * that does not hold up is no shift at all. Only a streaming delta is
 * recovered: the completion call is the one that can legitimately carry
 * rewritten text. A caller MUST reset the stream when this returns false — it
 * shifts the chunk offsets before it can know.
 */
function recoverTrim(state: MdStreamState, text: string, streaming: boolean): boolean {
  if (!streaming || !state.anchor || !state.lineStart) return false;
  const at = text.lastIndexOf(state.anchor);
  if (at < 0) return false;
  const stable = at + state.anchor.length;
  const shift = state.stableChars - stable;
  if (shift <= 0) return false;
  if (!text.startsWith(state.source.slice(shift))) return false;
  const chunks = state.region.chunks;
  for (const chunk of chunks) chunk.from -= shift;
  const keep = chunks.findIndex((chunk) => chunk.from >= 0);
  if (keep < 0) return false;
  const survivors = chunks.slice(keep);
  const head = createMdStream();
  const kept = survivors[0].from;
  const lines = text.slice(0, kept).split("\n");
  let from = 0;
  /* The head ends where the first survivor begins, so its last line is
     complete and split leaves a trailing empty entry to drop. */
  for (let i = 0; i < lines.length - 1; i++) {
    consume(head, lines[i], from);
    from += lines[i].length + 1;
  }
  if (head.run || head.sep !== survivors[0].sep) return false;
  for (const chunk of head.region.chunks) {
    chunk.key = state.region.keys++;
    chunk.element = <MdChunk key={chunk.key} nodes={chunk.nodes} />;
  }
  state.region.chunks = [...head.region.chunks, ...survivors];
  state.stableChars = stable;
  state.stableLines = state.region.chunks.reduce((total, chunk) => total + chunk.lines, 0);
  return true;
}

/**
 * Advances a streaming prose body to `text` and returns its tree.
 *
 * The cost of a call is the cost of what arrived: the text is sliced, split and
 * scanned only from the line still being written, each complete line is parsed
 * once into an append-only chunk list, and an open construct accumulates its
 * lines the same way instead of being re-read. Nothing already rendered is
 * re-parsed, re-walked or moved.
 */
export function advanceMdStream(state: MdStreamState, text: string, streaming: boolean, options: MdOptions = {}): ReactNode {
  if (state.rendered !== null && text === state.source && streaming === state.streaming && Boolean(options.components) === state.components) return state.rendered;
  if (Boolean(options.components) !== state.components) {
    state.components = Boolean(options.components);
    resetMdStream(state);
  }
  if (!reusable(state, text) && !recoverTrim(state, text, streaming)) resetMdStream(state);
  const tree = advance(state, text, streaming);
  /* The reducer's precedence, asked when a fence closes and again when the
     item completes: a unit the review parser recognises settles as one review
     card, so a component already drawn for it is withdrawn here, at the next
     check, and the row ends in the state a rescan shows. */
  if (state.components && !state.review && (state.closedComponent || !streaming)) {
    state.closedComponent = false;
    if (unitIsReview(text)) {
      resetMdStream(state);
      state.review = true;
      return advance(state, text, streaming);
    }
  }
  return tree;
}

function advance(state: MdStreamState, text: string, streaming: boolean): ReactNode {
  const rest = text.slice(state.stableChars);
  const lines = rest.split("\n");
  const complete = streaming ? lines.length - 1 : lines.length;
  let from = state.stableChars;
  for (let i = 0; i < complete; i++) {
    consume(state, lines[i], from);
    from += lines[i].length + 1;
    state.provisional = false;
  }
  if (complete > 0) {
    state.lineStart = from <= text.length;
    state.stableChars = Math.min(from, text.length);
    state.stableLines += complete;
    state.anchor = text.slice(Math.max(0, state.stableChars - ANCHOR), state.stableChars);
  }
  /* A completed message ends where it ends: an unclosed fence or a trailing run
     becomes its block, exactly as the transcript pass renders it. */
  if (!streaming && state.run) closeRun(state, true);

  let volatile_: ReactNode = null;
  if (streaming) {
    const last = lines[lines.length - 1];
    /* A message can stop ON its closing fence: that line has no newline yet,
       but the code between the fences is complete, and leaving the last block
       of an answer raw until the turn settles is the visible defect. */
    const closes = state.run?.kind === "fence" && FENCE_CLOSE_RE.test(last);
    const open = state.run?.kind === "fence" ? state.run.component : null;
    if (closes !== state.provisional) {
      paintRun(state, closes);
      state.provisional = closes;
      if (closes && open) state.closedComponent = true;
    }
    /* An open component fence holds the line being written inside its box. */
    if (!closes && open) paintRun(state, false, false, last);
    /* So does a table the row being written: at the end of an answer that row has no newline to wait for. */
    const row = state.run?.kind === "table" && state.run.rows.length > 1 && /^\s*\|/.test(last);
    if (row) paintRun(state, false, false, last);
    if (!closes && !open && !row) {
      const parts: ReactNode[] = [];
      if (state.sep) parts.push("\n");
      /* Inside a fence the tail is code; elsewhere the inline pass renders it,
         degrading to plain text for anything whose closer has not arrived.
         A line that is nothing BUT an image is left as text too: it becomes a
         thumbnail row when its newline lands, and embedding it inline first
         would only mount the image to throw it away a moment later. */
      const verbatim = state.run?.kind === "fence" || IMAGE_LINE_RE.test(last);
      parts.push(<Fragment key="v">{verbatim ? last : md(last)}</Fragment>);
      volatile_ = parts;
    }
  }

  const tree = <>{regionNodes(state.region)}{volatile_}</>;
  state.source = text;
  state.streaming = streaming;
  state.rendered = tree;
  return tree;
}

/**
 * A prose body that may still be streaming, rendered by the same grammar as a
 * settled transcript message — so nothing changes appearance when the echo of a
 * live turn lands.
 */
export function StreamingMd({ text, streaming, components = false }: { text: string; streaming: boolean; components?: boolean }): ReactNode {
  /* Held in state because it is grown across renders and must survive every one
     of them. Advancing it is idempotent, so a repeated render of the same text
     returns the same tree. */
  const [stream] = useState(createMdStream);
  return advanceMdStream(stream, text, streaming, { components });
}
