import mermaid from "mermaid";

import { DIAGRAM_ADMITTED_TYPES, DIAGRAM_BOXES, DIAGRAM_LIMITS, type DiagramBox, type DiagramReply, type DiagramRequest } from "./protocol";

/*
 * The diagram renderer. It runs ONLY inside the sandboxed render frame
 * (docs/investigations/intelligent-ui.md, section 3): an opaque origin with
 * `default-src 'none'`, reached over one MessageChannel port. Diagram text
 * goes in, an SVG string or an error comes back. Mermaid never runs in the
 * Viewer document.
 */

/* Keys a directive or front matter may not change: Mermaid's own secure set
   plus everything that decides labels, layout, theme and fonts. */
const SECURE = [
  "secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges",
  "htmlLabels", "flowchart", "sequence", "state", "layout", "look", "theme", "themeVariables", "themeCSS",
  "fontFamily", "altFontFamily",
];

type Db = Record<string, unknown>;

function call<T>(db: Db, name: string): T {
  const getter = db[name];
  if (typeof getter !== "function") throw new Error(`count_unreadable:${name}`);
  return (getter as () => T).call(db);
}

/** `close`: the same drawing with less air in it, for a room the usual one is too wide for. */
function configure(request: DiagramRequest, close = false): void {
  const { theme } = request;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    htmlLabels: false,
    layout: "dagre",
    look: "classic",
    /* An edge label covers the line it sits on. */
    themeCSS: ".edgeLabel rect{opacity:1;}",
    maxTextSize: DIAGRAM_LIMITS.sourceBytes,
    maxEdges: DIAGRAM_LIMITS.flowchart.edges,
    /* A node is as wide as its label. Mermaid's default minimum of 120 px
       draws every short label in an oversized box, and a state's label, which
       is centred from that minimum, sits at the left
       of its box. */
    flowchart: { htmlLabels: false, useMaxWidth: false, curve: "basis", minNodeWidth: 0, ...(close ? { padding: 8, nodeSpacing: 18, rankSpacing: 28, wrappingWidth: 104, diagramPadding: 2 } : { padding: 12, nodeSpacing: 36, rankSpacing: 40 }) },
    /* Long messages and notes wrap inside the room their participants give
       them: a note over two participants is otherwise drawn narrower than its
       own text. */
    sequence: { useMaxWidth: false, mirrorActors: false, messageMargin: 30, wrap: true, ...(close ? { actorMargin: 6, width: 84, diagramMarginX: 2, wrapPadding: 3 } : { actorMargin: 24, width: 124 }) },
    state: { useMaxWidth: false, minNodeWidth: 0, ...(close ? { nodeSpacing: 18, rankSpacing: 28, padding: 4 } : {}) },
    fontFamily: theme.font,
    fontSize: 13,
    theme: "base",
    themeVariables: {
      darkMode: theme.dark,
      fontFamily: theme.font,
      fontSize: "13px",
      background: theme.card,
      primaryColor: theme.sunken,
      primaryTextColor: theme.text,
      primaryBorderColor: theme.strong,
      secondaryColor: theme.card,
      secondaryTextColor: theme.text,
      secondaryBorderColor: theme.border,
      tertiaryColor: theme.card,
      tertiaryTextColor: theme.secondary,
      tertiaryBorderColor: theme.border,
      lineColor: theme.secondary,
      textColor: theme.text,
      mainBkg: theme.sunken,
      nodeBorder: theme.strong,
      clusterBkg: theme.canvas,
      clusterBorder: theme.border,
      titleColor: theme.secondary,
      edgeLabelBackground: theme.card,
      actorBkg: theme.sunken,
      actorBorder: theme.strong,
      actorTextColor: theme.text,
      actorLineColor: theme.border,
      signalColor: theme.secondary,
      signalTextColor: theme.text,
      labelBoxBkgColor: theme.sunken,
      labelBoxBorderColor: theme.border,
      labelTextColor: theme.text,
      loopTextColor: theme.secondary,
      noteBkgColor: theme.accentSoft,
      noteBorderColor: theme.border,
      noteTextColor: theme.text,
      activationBkgColor: theme.accentSoft,
      activationBorderColor: theme.strong,
      stateBkg: theme.sunken,
      stateLabelColor: theme.text,
      compositeBackground: theme.canvas,
      compositeTitleBackground: theme.sunken,
      transitionColor: theme.secondary,
      transitionLabelColor: theme.text,
      specialStateColor: theme.secondary,
    },
    secure: SECURE,
  });
}

let renders = 0;

/** What a reader must see whole: nodes, participants, and the words on the lines. */
const READ = ".node, rect.actor, .edgeLabel, .messageText, .note";

/** Lays an SVG out unseen and reads its width and where its boxes are. */
function measured(svg: string): { width: number; boxes: DiagramBox[] } {
  const place = document.createElement("div");
  place.innerHTML = svg;
  document.body.append(place);
  try {
    const root = place.querySelector("svg")!;
    const outer = root.getBoundingClientRect();
    const boxes: DiagramBox[] = [];
    for (const element of root.querySelectorAll(READ)) {
      const box = element.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) continue;
      boxes.push([box.left - outer.left, box.top - outer.top, box.width, box.height].map(Math.round) as DiagramBox);
      if (boxes.length === DIAGRAM_BOXES) break;
    }
    return { width: outer.width, boxes };
  } finally {
    place.remove();
  }
}

/** The margin Mermaid leaves round a state diagram has no setting: the closer layout keeps 2 px of its 8 at the sides. */
function trimmed(svg: string): string {
  const root = svg.slice(0, svg.indexOf(">") + 1);
  const [, x, y, width, height] = root.match(/viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/) ?? [];
  if (!width || Number(width) < 60) return svg;
  return root.replace(/viewBox="[^"]*"/, `viewBox="${Number(x) + 6} ${y} ${Number(width) - 12} ${height}"`).replace(/ width="[\d.]+"/, ` width="${Number(width) - 12}"`) + svg.slice(root.length);
}

const SIDEWAYS = /^(\s*(?:flowchart|graph)\s+)(?:LR|RL)\b/m;
/** Another layout is tried only while this much of the deadline is unspent. */
const REFIT_BEFORE_MS = 700;

async function draw(request: DiagramRequest): Promise<DiagramReply> {
  const started = performance.now();
  const base = { id: request.id } as const;
  const { source } = request;
  configure(request);

  /* 1. Type, without a parser: nothing is loaded for a refused type. */
  let type: string;
  try {
    type = mermaid.detectType(source);
  } catch {
    return { ...base, ok: false, error: "not_a_diagram" };
  }
  if (!(DIAGRAM_ADMITTED_TYPES as readonly string[]).includes(type)) return { ...base, ok: false, error: "type_refused", type };

  /* 2. Parse, with the admitted type's own parser. `maxEdges` refuses here. */
  let db: Db;
  let title = "";
  try {
    const diagram = await mermaid.mermaidAPI.getDiagramFromText(source);
    if (diagram.type !== type) return { ...base, ok: false, error: "type_mismatch", type: diagram.type };
    db = diagram.db as unknown as Db;
    if (typeof db.getAccTitle === "function") title = String((db.getAccTitle as () => unknown).call(db) ?? "");
  } catch {
    return { ...base, ok: false, error: "parse_error", type };
  }
  const parsedAt = performance.now();

  /* 3. Count what was parsed, per type, before any layout code runs. */
  let counts: Record<string, number>;
  try {
    if (type === "sequence") {
      counts = { entries: call<unknown[]>(db, "getMessages").length, participants: call<unknown[]>(db, "getActorKeys").length };
      if (!Number.isInteger(counts.entries) || !Number.isInteger(counts.participants)) throw new Error("count_unreadable");
      if (counts.entries > DIAGRAM_LIMITS.sequence.entries || counts.participants > DIAGRAM_LIMITS.sequence.participants) {
        return { ...base, ok: false, error: "over_limit", type, counts };
      }
    } else {
      const data = call<{ nodes?: unknown[]; edges?: unknown[] }>(db, "getData");
      if (!Array.isArray(data?.nodes) || !Array.isArray(data?.edges)) throw new Error("count_unreadable");
      counts = { nodes: data.nodes.length, edges: data.edges.length };
      const limit = type === "stateDiagram" ? DIAGRAM_LIMITS.state : DIAGRAM_LIMITS.flowchart;
      if (counts.nodes > limit.nodes || counts.edges > limit.edges) return { ...base, ok: false, error: "over_limit", type, counts };
    }
  } catch {
    return { ...base, ok: false, error: "count_unreadable", type };
  }

  /* 4. Only now, layout. */
  try {
    const result = await mermaid.render(`llv-diagram-${renders++}`, source);
    /* A source over `maxTextSize` comes back as a drawn notice typed as a
       flowchart; that notice must not be shown as the diagram. */
    if (result.diagramType !== type) return { ...base, ok: false, error: "type_mismatch", type: result.diagramType };
    let svg = result.svg;
    let { width, boxes } = measured(svg);
    let refitted = false;
    const tries = width > request.room ? [source, ...(SIDEWAYS.test(source) ? [source.replace(SIDEWAYS, "$1TB")] : [])] : [];
    for (const text of tries) {
      if (width <= request.room || performance.now() - started > REFIT_BEFORE_MS) break;
      configure(request, true);
      const next = await mermaid.render(`llv-diagram-${renders++}`, text);
      const closer = next.diagramType === "stateDiagram" ? trimmed(next.svg) : next.svg;
      const size = measured(closer);
      if (size.width >= width) continue;
      ({ width, boxes } = size);
      svg = closer;
      refitted = true;
    }
    const done = performance.now();
    return { ...base, ok: true, svg, type, title, counts, boxes, refitted, parseMs: Math.round(parsedAt - started), renderMs: Math.round(done - parsedAt) };
  } catch {
    return { ...base, ok: false, error: "render_error", type };
  }
}

/* One render at a time: the host queues, and this chain keeps a late request
   behind the one still running. */
let chain: Promise<void> = Promise.resolve();

function serve(port: MessagePort): void {
  port.onmessage = (event: MessageEvent<DiagramRequest>) => {
    const request = event.data;
    if (!request || typeof request.id !== "number" || typeof request.source !== "string") return;
    chain = chain.then(async () => {
      let reply: DiagramReply;
      try {
        reply = await draw(request);
      } catch {
        reply = { id: request.id, ok: false, error: "render_error" };
      }
      port.postMessage(reply);
    });
  };
}

window.addEventListener("message", (event) => {
  if (event.source !== window.parent || event.data !== "llv-diagram-port") return;
  const port = event.ports[0];
  if (port) serve(port);
});
window.parent.postMessage("llv-diagram-ready", "*");
