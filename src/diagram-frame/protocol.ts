/*
 * What the Viewer and the diagram render frame say to each other over their
 * MessageChannel port, and the limits both sides enforce
 * (docs/investigations/intelligent-ui.md, section 3, "Limits").
 */

export const DIAGRAM_LIMITS = {
  /** Checked by the host before anything is sent. */
  sourceBytes: 4 * 1024,
  sourceLines: 50,
  flowchart: { nodes: 50, edges: 40 },
  sequence: { entries: 60, participants: 12 },
  /* Lowered from 30 and 40 by the prototype's own measurement: at that size a
     state diagram took 1.3 to 2.2 s on the page's thread at 4x throttle and
     expired once (docs/design/intelligent-ui/README.md). */
  state: { nodes: 20, edges: 25 },
  /** The width and height a node may ask for, in px. */
  nodeSide: 1_000,
  /** Measured by the host; a late reply is dropped. */
  deadlineMs: 2_000,
  /** The reply's SVG, before the XML pass. */
  svgBytes: 1024 * 1024,
} as const;

/* Front matter, and the `@{ … }` of a node, an edge or a participant. Mermaid
   takes `%%{…}%%` out before it parses, so one may stand inside the opening. */
const DIAGRAM_YAML = /^\s*---|@(?:\{|%%\{)/;
/* A name YAML gives a value (`&a`) and a use of it (`*a`). In YAML's own
   terms: only its white space and brackets end a name. */
const YAML_NAMED = /&[^ \t\r\n,[\]{}]/;
const YAML_REUSED = /\*[^ \t\r\n,[\]{}]/;

/**
 * Mermaid reads those places with a YAML loader and writes the values out as
 * text. There a value may repeat another by name, so a list of ten names of a
 * list of ten names grows tenfold a line: 449 bytes held the page for 15 s,
 * before anything could be counted. The frame shares the page's thread, so no
 * deadline ends that. A diagram needs no such name, and text with one never
 * reaches Mermaid.
 */
export const diagramRepeatsByName = (source: string): boolean =>
  DIAGRAM_YAML.test(source) && YAML_NAMED.test(source) && YAML_REUSED.test(source);

/* What Mermaid takes out of a source before it reads one. */
const DIAGRAM_ASIDE = /%%\{[\s\S]*?\}%%|^[ \t]*%%[^\n]*$/gm;
const NODE_SETTINGS = /@\{((?:"[^"]*"|[^"}])*)/g;
const NODE_SIDE = /(?:^|[\s{,?])(["']?)[wh]\1\s*:\s*["']?(\d{1,4}(?:\.\d+)?(?![\w.+\\]))?/g;

/**
 * A node may ask for any size (`A@{ icon: "x", h: 1000000 }`), and the cost of
 * a drawing grows with its size and not with what the limits above count: 114
 * bytes held the page for over 30 s. True when a side is anything but a plain
 * number within the limit. The frame checks the sides it parsed as well, for a
 * key written in a way this does not read.
 */
export const diagramNodeTooLarge = (source: string): boolean =>
  [...source.replace(DIAGRAM_ASIDE, "").matchAll(NODE_SETTINGS)].some(([, settings]) =>
    [...settings!.matchAll(NODE_SIDE)].some(([, , side]) => side === undefined || Number(side) > DIAGRAM_LIMITS.nodeSide));

/** Mermaid detector ids: `flowchart`/`graph`, `sequenceDiagram`, both state keywords. */
export const DIAGRAM_ADMITTED_TYPES = ["flowchart-v2", "sequence", "stateDiagram"] as const;

export interface DiagramTheme {
  dark: boolean;
  font: string;
  canvas: string;
  card: string;
  sunken: string;
  border: string;
  strong: string;
  text: string;
  secondary: string;
  accentSoft: string;
}

export interface DiagramRequest {
  id: number;
  source: string;
  theme: DiagramTheme;
  /** The width a drawing may take at full size where it will be shown. One
      that needs more is laid out again, closer, and a sideways flowchart from
      the top down. */
  room: number;
}

/** A node or a label of a drawing, in its own px: left, top, width, height. */
export type DiagramBox = [number, number, number, number];
/** Most boxes a reply names; the view of a diagram with more starts by the first of them. */
export const DIAGRAM_BOXES = 160;

export type DiagramError =
  | "not_a_diagram" | "type_refused" | "parse_error" | "over_limit" | "count_unreadable" | "type_mismatch" | "render_error";

export type DiagramReply =
  | { id: number; ok: true; svg: string; type: string; title: string; counts: Record<string, number>; boxes: DiagramBox[]; refitted: boolean; parseMs: number; renderMs: number }
  | { id: number; ok: false; error: DiagramError; type?: string; counts?: Record<string, number> };

/** Where the frame's renderer assets are served from, relative to the Viewer's origin. */
export const DIAGRAM_FRAME_BASE = "/diagram-frame/dist/";
export const DIAGRAM_FRAME_ENTRY = "renderer.js";
/** The frame's sandbox: scripts and nothing else, so its origin is opaque. The
    document preview's frame uses the same policy (`FRAME_SANDBOX` in
    src/lib/artifact/frameScope.ts, a server module this one cannot import). */
export const DIAGRAM_FRAME_SANDBOX = "allow-scripts";
