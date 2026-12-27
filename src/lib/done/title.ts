const TITLE_MAX = 200;

export function firstLine(text: string | null | undefined): string {
  const line = (text ?? "").split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim() ?? "";
  return line.length <= TITLE_MAX ? line : `${line.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}
