import type { Pipeline } from "@/lib/pipelines/types";

const TITLE_MAX = 200;

export function firstLine(text: string | null | undefined): string {
  const line = (text ?? "").split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim() ?? "";
  return line.length <= TITLE_MAX ? line : `${line.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

// The shared archive cache crosses Next.js module boundaries. Keep only a
// detached, bounded first line on the record, outside JSON and enumeration.
const title = Symbol.for("delegatus.archivedTaskTitle");

export function retainArchivedTitle(lane: Pipeline): number {
  const line = firstLine(lane.task);
  Object.defineProperty(lane, title, { value: Buffer.from(line, "utf16le").toString("utf16le") });
  return line.length * 2;
}

export function archivedTitle(lane: Pipeline): string | undefined {
  return (lane as Pipeline & { [title]?: string })[title];
}
