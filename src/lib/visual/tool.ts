import type { z } from "zod";

import { DIAGRAM_LIMITS, diagramNodeTooLarge, diagramRepeatsByName } from "@/diagram-frame/protocol";

import { COMPONENT_LANGUAGES } from "./componentSpans";
import { chartFault, chartSchema, compareFault, compareSchema, metricsSchema, tableFault, tableSchema, timelineSchema } from "./schemas";

/*
 * `show_visual`: the same figures an answer holds as fenced blocks, shown by a
 * tool call. The server answers with it and the feed draws with it, so a call
 * that was accepted is a call that is drawn. It turns the arguments into the
 * body of the block an agent would have written, and one renderer draws both.
 */

export const SHOW_VISUAL = "show_visual";
export const VISUAL_KINDS = [...COMPONENT_LANGUAGES, "table"] as const;
export type VisualKind = (typeof VISUAL_KINDS)[number];

/**
 * The longest call accepted, in characters of its JSON. A record is cut for
 * display at 4,000 characters in one string and 24,000 in total, and the
 * diagram's source is one string of it, so a whole call under the smaller
 * bound fits wherever it is read. More data goes in a fenced block, which
 * takes 16 KB.
 */
export const VISUAL_CALL_MAX = 4_000;
const TITLE_MAX = 120;

/** `source` is the block's body; a table's is its pipe rows. */
export type VisualCall = { kind: VisualKind; title: string; source: string };
export type VisualAnswer = { ok: true; visual: VisualCall } | { ok: false; error: string };

type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields | null => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : null;

/** `series[1].data[3]` for a path of keys and positions. */
function spell(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, step) => typeof step === "number" ? `${text}[${step}]` : text ? `${text}.${String(step)}` : String(step), "");
}

/** The first thing a schema refused, by the field it is in. */
function refusal(error: z.ZodError): string {
  const issue = error.issues[0]!;
  const at = spell(issue.path);
  const words = issue.message.replace(/^Invalid (?:input|option): /, "").replace(/^Invalid input$/, "not a number a figure can hold");
  return `data${at ? `.${at}` : ""}: ${words}`;
}

function checked<T>(schema: z.ZodType<T>, value: Fields, fault: (data: T) => string | null): { data: T } | { error: string } {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return { error: refusal(parsed.error) };
  const wrong = fault(parsed.data);
  return wrong ? { error: `data.${wrong}` } : { data: parsed.data };
}

const none = () => null;
/** One cell of a pipe row: a bar would end it and a new line would end the row. */
const cell = (value: string | number) => String(value).replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|") || " ";
const row = (cells: readonly (string | number)[]) => `| ${cells.map(cell).join(" | ")} |`;

const DIAGRAM_START = /^(?:flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?)\b/;

function diagram(source: string): string | null {
  const lines = source.split("\n");
  if (new TextEncoder().encode(source).length > DIAGRAM_LIMITS.sourceBytes) return `data is over ${DIAGRAM_LIMITS.sourceBytes} bytes`;
  if (lines.length > DIAGRAM_LIMITS.sourceLines) return `data has ${lines.length} lines, at most ${DIAGRAM_LIMITS.sourceLines}`;
  if (lines.some((line) => /^\s*```/.test(line))) return "data holds a ``` line; send the diagram's text alone";
  if (diagramRepeatsByName(source)) return "data repeats a YAML value by name (&name, *name); write each value out";
  if (diagramNodeTooLarge(source)) return `data gives a node a w or h that is not a plain number up to ${DIAGRAM_LIMITS.nodeSide}`;
  const first = lines.map((line) => line.trim()).find((line) => line && !line.startsWith("%%")) ?? "";
  return DIAGRAM_START.test(first) ? null : "data must begin with flowchart, sequenceDiagram or stateDiagram-v2";
}

/** The arguments of a call as the figure they show, or the field that is wrong. */
export function readVisualCall(args: unknown): VisualAnswer {
  const fields = fieldsOf(args) ?? {};
  const no = (error: string): VisualAnswer => ({ ok: false, error });
  const kind = VISUAL_KINDS.find((known) => known === fields.kind);
  if (!kind) return no(`kind: expected one of ${VISUAL_KINDS.join(", ")}`);
  if (fields.title !== undefined && fields.title !== null && typeof fields.title !== "string") return no("title: expected string");
  const title = (fields.title as string | null | undefined)?.trim() ?? "";
  if (title.length > TITLE_MAX) return no(`title: ${title.length} characters, at most ${TITLE_MAX}`);
  let size: number;
  try { size = JSON.stringify({ kind, title, data: fields.data }).length; } catch { return no("data: not JSON"); }
  if (size > VISUAL_CALL_MAX) return no(`data: the call is ${size} characters, at most ${VISUAL_CALL_MAX}; show fewer points or write it as a fenced block`);

  if (kind === "mermaid") {
    if (typeof fields.data !== "string" || !fields.data.trim()) return no("data: expected the Mermaid text as a string");
    const source = fields.data.replace(/\r\n?/g, "\n").trim();
    const wrong = diagram(source);
    return wrong ? no(wrong) : { ok: true, visual: { kind, title, source } };
  }
  let given: unknown = fields.data;
  if (typeof given === "string") {
    try { given = JSON.parse(given); } catch { return no("data: expected an object, the text is not JSON"); }
  }
  const data = fieldsOf(given);
  if (!data) return no("data: expected an object");
  if (kind === "table") {
    const table = checked(tableSchema, data, tableFault);
    if ("error" in table) return no(table.error);
    const { columns, rows } = table.data;
    return { ok: true, visual: { kind, title, source: [row(columns), `|${columns.map(() => "---|").join("")}`, ...rows.map(row)].join("\n") } };
  }
  const own = title ? { ...data, title } : data;
  const read = kind === "chart" ? checked(chartSchema, own, (chart) => chartFault(chart)?.text ?? null)
    : kind === "timeline" ? checked(timelineSchema, own, none)
    : kind === "metrics" ? checked(metricsSchema, own, none)
    : checked(compareSchema, own, compareFault);
  if ("error" in read) return no(read.error);
  return { ok: true, visual: { kind, title: title || (read.data.title ?? ""), source: JSON.stringify(read.data) } };
}

const NAME_RE = /(?:^|__|\.)show_visual$/;
/** A tool by any name an engine records it under: `mcp__viewer__show_visual`, `show_visual`. */
export const isShowVisual = (tool: string): boolean => NAME_RE.test(tool);

/**
 * A call's arguments for a display record. Every other tool's arguments are
 * cut there field by field; a figure is whole or it is no figure, so an
 * accepted size keeps its fields as they are and anything longer is left to
 * the ordinary cut. Null when this is not such a call.
 */
export function visualArgs(tool: string, args: unknown): Fields | null {
  if (!isShowVisual(tool)) return null;
  const fields = fieldsOf(args);
  if (!fields) return null;
  const own = { kind: fields.kind, ...(fields.title === undefined ? {} : { title: fields.title }), data: fields.data };
  try { return JSON.stringify({ kind: own.kind, title: fields.title ?? "", data: own.data }).length <= VISUAL_CALL_MAX ? own : null; } catch { return null; }
}
