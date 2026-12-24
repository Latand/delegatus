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

/** `close`: the same drawing with less air in it, for a room the usual one is too wide for. `tight` has the least a drawing stays readable with. */
type Air = "usual" | "close" | "tight";

function configure(request: DiagramRequest, air: Air = "usual"): void {
  const close = air !== "usual";
  const tight = air === "tight";
  const { theme } = request;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    htmlLabels: false,
    layout: "dagre",
    look: "classic",
    /* An edge label covers the line it sits on. */
    themeCSS: `.edgeLabel rect,.edgeLabel .label rect{opacity:1;fill:${theme.card};}`,
    maxTextSize: DIAGRAM_LIMITS.sourceBytes,
    maxEdges: DIAGRAM_LIMITS.flowchart.edges,
    /* A node is as wide as its label. Mermaid's default minimum of 120 px
       draws every short label in an oversized box, and a state's label, which
       is centred from that minimum, sits at the left
       of its box. */
    flowchart: { htmlLabels: false, useMaxWidth: false, curve: "basis", minNodeWidth: 0, subGraphTitleMargin: { top: 5, bottom: 9 }, diagramPadding: MARGIN, ...(close ? { padding: tight ? 6 : 8, nodeSpacing: tight ? 12 : 18, rankSpacing: tight ? 24 : 28, wrappingWidth: Math.max(WRAP[air], longestWord(request)) } : { padding: 12, nodeSpacing: 36, rankSpacing: 40 }) },
    /* `wrapped` has broken the names, the messages and the notes into lines, so
       two participants stand as far apart as the words between them need, and
       no word crosses a lifeline. */
    sequence: { useMaxWidth: false, mirrorActors: false, messageMargin: 30, wrap: false, diagramMarginX: MARGIN, wrapPadding: tight ? 3 : 4, ...(tight ? { actorMargin: 3, width: 46 } : close ? { actorMargin: 8, width: 84 } : { actorMargin: 24, width: 124 }) },
    state: { useMaxWidth: false, minNodeWidth: 0, ...(close ? { nodeSpacing: tight ? 8 : 18, rankSpacing: tight ? 24 : 28, padding: 4 } : {}) },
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

/** What stays clear round a drawing, so nothing lies on its edge at full size either. */
const MARGIN = 8;

/** The width a line of a label is broken at. */
const WRAP: Record<Air, number> = { usual: 128, close: 104, tight: 80 };

let ruler: CanvasRenderingContext2D | null = null;
function wide(text: string, theme: DiagramRequest["theme"]): number {
  ruler ??= document.createElement("canvas").getContext("2d");
  if (!ruler) return text.length * 7;
  ruler.font = `13px ${theme.font}`;
  return ruler.measureText(text).width;
}

/** The longest word of a source: a label narrower than it is drawn with the word broken in two. */
function longestWord({ source, theme }: DiagramRequest): number {
  return Math.min(180, Math.ceil(Math.max(0, ...source.split(/[\s[\](){}|"]+/).map((word) => wide(word, theme)))) + 2);
}

/** A label broken between words, no line over `room` unless one word is. Lines its author broke stay broken. */
function lines(text: string, room: number, theme: DiagramRequest["theme"]): string {
  return text.trim().split(/\s*<br\s*\/?>\s*/i).flatMap((line) => {
    const out: string[] = [];
    for (const word of line.split(/\s+/)) {
      const longer = out.length ? `${out[out.length - 1]} ${word}` : word;
      if (out.length && wide(longer, theme) <= room) out[out.length - 1] = longer; else out.push(word);
    }
    return out;
  }).join("<br/>");
}

/** The words Mermaid breaks badly or not at all, broken here: everything said in a sequence, and the labels on the lines of the others once they are drawn closer. */
function wrapped(source: string, type: string, air: Air, theme: DiagramRequest["theme"]): string {
  const room = WRAP[air];
  if (type === "sequence") {
    return source
      .replace(/^(\s*(?:participant|actor)\s+\S+\s+as\s+)(.+)$/gm, (_, head, name) => head + lines(name, air === "tight" ? 56 : Math.min(room, 112), theme))
      .replace(/^(\s*(?:note\s[^:\n]+|[^\s:][^:\n]*?-{1,2}(?:>>|>|x|\))[^:\n]*)):(.+)$/gim, (_, head, said) => `${head}: ${lines(said, /^\s*note/i.test(head) ? room - 12 : room, theme)}`);
  }
  if (air === "usual") return source;
  if (type === "stateDiagram") return source.replace(/^(\s*\S+\s*-->\s*[^\s:]+\s*):(.+)$/gm, (_, head, label) => `${head}: ${lines(label, air === "tight" ? 48 : room, theme)}`);
  return source.replace(/\|("?)([^|"\n]+)\1\|/g, (_, quote, label) => `|${quote}${lines(label, room, theme)}${quote}|`);
}

let renders = 0;

/** What a reader must see whole: nodes, participants, and the words on the lines. */
const READ = ".node, rect.actor, .edgeLabel, .messageText, .note, .cluster-label";

/** Most points read along the lines of one drawing, and most places tried for one title: a long line is read in longer steps. */
const LINE_POINTS = 4_000;
const TITLE_PLACES = 500;

/** What a group's title keeps clear of lines and of their labels. */
const TITLE_CLEAR = 4;

/**
 * Mermaid sets a group's title in the middle of its strip whatever runs
 * through there. Here it stands over the group's first boxes, so a view that
 * shows them names their group too, or at the nearest place no line crosses;
 * where every place is crossed, it lies over the lines on the group's ground.
 */
function clearTitles(root: SVGSVGElement, ground: string): boolean {
  const titles = [...root.querySelectorAll<SVGGElement>(".cluster-label")].filter((title) => title.textContent?.trim());
  if (!titles.length) return false;
  const spots: DOMRect[] = [...root.querySelectorAll(".edgeLabel")].map((label) => label.getBoundingClientRect()).filter((box) => box.width > 1);
  const paths = [...root.querySelectorAll<SVGPathElement>(".edgePaths path")].map((path) => ({ path, length: path.getTotalLength() }));
  const step = Math.max(3, paths.reduce((sum, { length }) => sum + length, 0) / LINE_POINTS);
  for (const { path, length } of paths) {
    const to = path.getScreenCTM();
    if (!to) continue;
    for (let at = 0; at <= length; at += step) {
      const point = path.getPointAtLength(at).matrixTransform(to);
      spots.push(new DOMRect(point.x, point.y, 0, 0));
    }
  }
  const nodes = [...root.querySelectorAll(".node")].map((node) => node.getBoundingClientRect()).sort((a, b) => a.top - b.top);
  let moved = false;
  for (const title of titles) {
    const words = title.getBoundingClientRect();
    const group = title.closest(".cluster")?.querySelector("rect")?.getBoundingClientRect();
    if (!group || !words.width) continue;
    const near = spots.filter((spot) => spot.bottom > words.top - 2 && spot.top < words.bottom + 2);
    const crossed = (left: number) => near.some((spot) => spot.right > left - TITLE_CLEAR && spot.left < left + words.width + TITLE_CLEAR);
    const inside = nodes.filter((node) => node.left >= group.left && node.right <= group.right && node.top >= group.top && node.bottom <= group.bottom);
    const first = inside.filter((node) => node.top - inside[0]!.top < 12);
    const [from, to] = [group.left + 8, group.right - 8 - words.width];
    if (!first.length || to < from) continue;
    const middle = (Math.min(...first.map((node) => node.left)) + Math.max(...first.map((node) => node.right))) / 2;
    const wanted = Math.max(from, Math.min(to, middle - words.width / 2));
    const places = [wanted];
    for (let left = from; left <= to; left += Math.max(4, (to - from) / TITLE_PLACES)) places.push(left);
    places.sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted));
    const free = places.find((left) => !crossed(left));
    if (free !== undefined) title.setAttribute("transform", `translate(${free - words.left}, 0) ${title.getAttribute("transform") ?? ""}`);
    else {
      const box = title.getBBox();
      const under = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      for (const [key, value] of Object.entries({ x: box.x - 3, y: box.y, width: box.width + 6, height: box.height })) under.setAttribute(key, String(value));
      under.setAttribute("style", `fill:${ground};stroke:none`);
      title.prepend(under);
      title.closest(".root")?.append(title);
    }
    moved = true;
  }
  return moved;
}

/** Lays an SVG out unseen, clears its groups' titles, and reads its width and where its boxes are. */
function measured(drawn: string, ground: string): { svg: string; width: number; boxes: DiagramBox[] } {
  const place = document.createElement("div");
  place.innerHTML = drawn;
  document.body.append(place);
  try {
    const root = place.querySelector("svg")!;
    const svg = clearTitles(root, ground) ? new XMLSerializer().serializeToString(root) : drawn;
    const outer = root.getBoundingClientRect();
    const boxes: DiagramBox[] = [];
    for (const element of root.querySelectorAll(READ)) {
      const box = element.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) continue;
      boxes.push([box.left - outer.left, box.top - outer.top, box.width, box.height].map(Math.round) as DiagramBox);
      if (boxes.length === DIAGRAM_BOXES) break;
    }
    return { svg, width: outer.width, boxes };
  } finally {
    place.remove();
  }
}

const SIDEWAYS = /^(\s*(?:flowchart|graph)\s+)(?:LR|RL)\b/m;
/** Another layout is tried only where one as slow as the last ends this long after the start: the host waits two seconds. */
const REFIT_BY_MS = 1_400;
/** Closer gaps take about a quarter off a drawing's width. One wider than this beside its room goes straight to running down. */
const TOO_WIDE = 1.6;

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
      const data = call<{ nodes?: { assetWidth?: number; assetHeight?: number }[]; edges?: unknown[] }>(db, "getData");
      if (!Array.isArray(data?.nodes) || !Array.isArray(data?.edges)) throw new Error("count_unreadable");
      counts = { nodes: data.nodes.length, edges: data.edges.length };
      const limit = type === "stateDiagram" ? DIAGRAM_LIMITS.state : DIAGRAM_LIMITS.flowchart;
      if (counts.nodes > limit.nodes || counts.edges > limit.edges
        || data.nodes.some((node) => [node.assetWidth, node.assetHeight].some((side) => side !== undefined && !(side <= DIAGRAM_LIMITS.nodeSide)))) {
        return { ...base, ok: false, error: "over_limit", type, counts };
      }
    }
  } catch {
    return { ...base, ok: false, error: "count_unreadable", type };
  }

  /* 4. Only now, layout. */
  try {
    const ground = request.theme.canvas;
    let from = performance.now();
    const result = await mermaid.render(`llv-diagram-${renders++}`, wrapped(source, type, "usual", request.theme));
    /* A source over `maxTextSize` comes back as a drawn notice typed as a
       flowchart; that notice must not be shown as the diagram. */
    if (result.diagramType !== type) return { ...base, ok: false, error: "type_mismatch", type: result.diagramType };
    let { svg, width, boxes } = measured(result.svg, ground);
    let refitted = false;
    const down = SIDEWAYS.test(source) ? source.replace(SIDEWAYS, "$1TB") : null;
    const tries: [string, Air][] = down ? [...(width > request.room * TOO_WIDE ? [] : [[source, "close"] as [string, Air]]), [down, "close"], [down, "tight"]] : [[source, "close"], [source, "tight"]];
    for (const [text, air] of tries) {
      const now = performance.now();
      if (width <= request.room || now - started + (now - from) > REFIT_BY_MS) break;
      from = now;
      configure(request, air);
      const next = measured((await mermaid.render(`llv-diagram-${renders++}`, wrapped(text, type, air, request.theme))).svg, ground);
      if (next.width >= width) continue;
      ({ svg, width, boxes } = next);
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
