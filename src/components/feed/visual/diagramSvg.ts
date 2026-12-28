import { SaxesParser } from "saxes";

import { DIAGRAM_LIMITS } from "@/diagram-frame/protocol";

/*
 * The host's check of an SVG the render frame returned
 * (docs/investigations/intelligent-ui.md, section 3, item 4). The reply is
 * parsed as strict XML and held to an allow-list of the elements Mermaid
 * emits for a flowchart, a sequence and a state diagram. It is never assigned
 * to the DOM as markup: an accepted reply is shown as an image.
 */

const ELEMENTS = new Set([
  "svg", "g", "defs", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan",
  "marker", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "pattern", "symbol", "use",
  "filter", "feDropShadow", "feGaussianBlur", "feOffset", "feMerge", "feMergeNode", "feFlood", "feComposite", "feColorMatrix", "feBlend",
  "style", "title", "desc",
]);

/* A `url()` may only name a fragment of the same document. */
const FOREIGN_URL = /url\(\s*(?!["']?#)/i;
const STYLE_REFUSED = /@import|@font-face|@namespace|expression\s*\(|javascript:|-moz-binding|behavior\s*:/i;

export type SvgRefusal = "too_large" | "not_xml" | "element" | "attribute" | "reference" | "style" | "no_size";

export interface AcceptedSvg {
  ok: true;
  svg: string;
  width: number;
  height: number;
  title: string;
  /** Where the root element's content begins, and the box its coordinates are in. */
  bodyStart: number;
  box: { x: number; y: number; width: number; height: number };
}

export function checkDiagramSvg(svg: string): AcceptedSvg | { ok: false; reason: SvgRefusal; detail?: string } {
  if (new TextEncoder().encode(svg).length > DIAGRAM_LIMITS.svgBytes) return { ok: false, reason: "too_large" };
  let refusal: { reason: SvgRefusal; detail?: string } | null = null;
  const refuse = (reason: SvgRefusal, detail?: string) => { refusal ??= { reason, detail }; };
  let depth = 0;
  let width = NaN;
  let height = NaN;
  let viewBox = "";
  let bodyStart = -1;
  let inStyle = false;
  let inTitle = 0;
  let title = "";
  const parser = new SaxesParser({ xmlns: false });
  parser.on("error", (error) => refuse("not_xml", error.message.slice(0, 120)));
  parser.on("doctype", () => refuse("not_xml", "doctype"));
  parser.on("processinginstruction", () => refuse("not_xml", "processing instruction"));
  parser.on("opentag", (tag) => {
    const name = tag.name;
    if (!ELEMENTS.has(name)) return refuse("element", name);
    if (depth === 0 && name !== "svg") return refuse("element", name);
    for (const [key, raw] of Object.entries(tag.attributes)) {
      const value = String(raw);
      const attribute = key.toLowerCase();
      if (attribute.startsWith("on")) return refuse("attribute", key);
      if (attribute === "href" || attribute.endsWith(":href") || attribute === "src") {
        if (!value.startsWith("#")) return refuse("reference", `${name} ${key}`);
        continue;
      }
      if (/javascript:/i.test(value)) return refuse("reference", key);
      if (FOREIGN_URL.test(value)) return refuse("reference", key);
      if (attribute === "style" && STYLE_REFUSED.test(value)) return refuse("style", key);
    }
    if (depth === 0) {
      width = Number.parseFloat(String(tag.attributes.width ?? ""));
      height = Number.parseFloat(String(tag.attributes.height ?? ""));
      viewBox = String(tag.attributes.viewBox ?? "");
      bodyStart = parser.position;
    }
    if (name === "style") inStyle = true;
    /* The diagram's accessible title is the root's own <title>. */
    if (name === "title" && depth === 1) inTitle = 1;
    depth++;
  });
  parser.on("closetag", (tag) => {
    depth--;
    if (tag.name === "style") inStyle = false;
    if (tag.name === "title") inTitle = 0;
  });
  const text = (value: string) => {
    if (inStyle && (STYLE_REFUSED.test(value) || FOREIGN_URL.test(value))) refuse("style");
    if (inTitle) title += value;
  };
  parser.on("text", text);
  parser.on("cdata", text);
  try {
    parser.write(svg).close();
  } catch (error) {
    refuse("not_xml", error instanceof Error ? error.message.slice(0, 120) : undefined);
  }
  if (refusal) return { ok: false, ...(refusal as { reason: SvgRefusal; detail?: string }) };
  const view = viewBox.trim().split(/[\s,]+/).map(Number);
  const viewed = view.length === 4 && view.every(Number.isFinite) && view[2] > 0 && view[3] > 0;
  if (!(width > 0 && height > 0) && viewed) [width, height] = [view[2], view[3]];
  if (!(width > 0 && height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return { ok: false, reason: "no_size" };
  const box = viewed ? { x: view[0], y: view[1], width: view[2], height: view[3] } : { x: 0, y: 0, width, height };
  return { ok: true, svg, width: Math.ceil(width), height: Math.ceil(height), title: title.trim().slice(0, 200), bodyStart, box };
}

/**
 * The accepted drawing on an opaque ground of the host's own colour. A
 * diagram is transparent, and the full-screen viewer shows a picture on a
 * dark backdrop whatever the theme. The one element added is written here,
 * from numbers the check read and a colour the host computed: nothing from
 * the diagram text reaches it.
 */
export function withDiagramGround(accepted: AcceptedSvg, colour: string): string {
  const { svg, bodyStart, box } = accepted;
  if (!/^#[0-9a-f]{6}$/i.test(colour) || bodyStart <= 0 || svg[bodyStart - 1] !== ">") return svg;
  const ground = `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" fill="${colour}"/>`;
  return svg.slice(0, bodyStart) + ground + svg.slice(bodyStart);
}
