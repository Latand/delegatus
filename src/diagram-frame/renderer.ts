import mermaid from "mermaid";

import { DIAGRAM_ADMITTED_TYPES, DIAGRAM_LIMITS, type DiagramReply, type DiagramRequest } from "./protocol";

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

function configure(request: DiagramRequest): void {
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
    flowchart: { htmlLabels: false, useMaxWidth: false, curve: "basis", padding: 12, nodeSpacing: 36, rankSpacing: 40, minNodeWidth: 0 },
    /* Long messages and notes wrap inside the room their participants give
       them: a note over two participants is otherwise drawn narrower than its
       own text. */
    sequence: { useMaxWidth: false, mirrorActors: false, actorMargin: 24, width: 124, messageMargin: 30, wrap: true },
    state: { useMaxWidth: false, minNodeWidth: 0 },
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
    const done = performance.now();
    return { ...base, ok: true, svg: result.svg, type, title, counts, parseMs: Math.round(parsedAt - started), renderMs: Math.round(done - parsedAt) };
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
