import type { DiffModel } from "../diff";
import { redactTranscriptText } from "../toolRedaction";
import { cleanShellCommand } from "../tools";

/* What one call does, in words both engines share. An adapter (`claude.ts`,
   `codex.ts`) turns its engine's tool names and arguments into these facts;
   everything after it — titles, blocks, the drawing — reads only them. Every
   string here is redacted and short; the full input is read on demand. */

export type EditedFile = { file: string; added?: number; removed?: number };
export type AgentAct = "start" | "message" | "wait" | "update" | "stop";
export type BackgroundAct = "output" | "input" | "watch" | "stop" | "wake" | "schedule" | "pause";

export type CallFacts =
  | { kind: "read"; file: string; more: number; lines?: readonly [number, number] }
  | { kind: "list"; where: string }
  | { kind: "search"; what: string; where: string }
  | { kind: "edit"; files: readonly EditedFile[]; more: boolean }
  /** `note` is the engine's own words for the command, where it gives them. */
  | { kind: "command"; command: string; note?: string }
  | { kind: "web"; query: string; address: string }
  | { kind: "mcp"; server: string; tool: string }
  | { kind: "agent"; act: AgentAct; task: string; name: string }
  | { kind: "plan" }
  | { kind: "picture"; act: "view" | "make"; what: string }
  | { kind: "background"; act: BackgroundAct; what: string }
  | { kind: "question"; what: string }
  | { kind: "skill"; name: string }
  /** A Codex script whose own operations were not recorded; `does` is the
      first one its source names. With `shell` it is one command and nothing
      else, so it reads as that command. With `edits` it is one patch and
      nothing else, so it reads as that edit. */
  | { kind: "script"; does: string; more: number; shell?: true; edits?: CallFacts }
  | { kind: "other"; tool: string };

export type Args = Record<string, unknown>;

export const text = (value: unknown): string => typeof value === "string" ? value : "";
const LABEL_MAX = 160;
/** Enough of any argument to title a call; the rest is never scanned. */
const SOURCE_MAX = 4_000;

/** One redacted line, short enough for a title. */
export function label(value: unknown, max = LABEL_MAX): string {
  const line = redactTranscriptText(text(value).slice(0, SOURCE_MAX)).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const LONG_ID = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{24,}\b/gi;
/** An absolute path of three or more parts, up to its last one. */
const LONG_PATH = /(^|[\s"'=(:])(?:~|\$HOME)?\/(?:[^\s"'/]+\/){2,}(?=[^\s"'/])/g;

const SHELL = /^(?:[\w./-]{0,64}\/)?(?:ba|z|da)?sh\s+-[a-z]*c\s+(["']?)/;
/** Statements that only prepare the shell. */
const PREPARATION = /^\s*(?:set\s+[-+][^\n;&|]{0,80}|cd\s+[^\s;&|]{1,256}|umask\s+\d+|export\s+\w+=[^\n;&|]{0,256}|#[^\n]{0,400}(?=\n))\s*(?:;|&&|\n)\s*/;

/** The first thing a script really does. */
function afterPreparation(command: string): string {
  let rest = command.replace(SHELL, "");
  for (let i = 0; i < 12; i += 1) {
    const next = rest.replace(PREPARATION, "");
    if (next === rest || !next.trim()) break;
    rest = next;
  }
  return rest;
}

/** A command as a person reads it: no wrapper, no long path, no full id. */
export function humanCommand(command: string): string {
  const source = command.slice(0, SOURCE_MAX);
  const whole = cleanShellCommand(source);
  /* A wrapper whose quotes the whole reading could not pair up. */
  const clean = cleanShellCommand(afterPreparation(/^["']/.test(whole) || /\n/.test(source) ? source : whole));
  return label(clean.replace(LONG_PATH, "$1").replace(LONG_ID, (id) => `${id.slice(0, 7)}…`));
}

export function fileName(path: unknown): string {
  const clean = text(path).replace(/[/\\]+$/, "");
  return label(clean.split(/[/\\]/).pop() || clean, 120);
}

/** A place in the project: the last two parts of a long path. */
function place(path: string): string {
  const parts = path.replace(/[/\\]+$/, "").split("/").filter(Boolean);
  return label(parts.length > 2 && path.startsWith("/") ? parts.slice(-2).join("/") : path === "." ? "" : path, 120);
}

export function readFacts(path: unknown, from?: number, count?: number): CallFacts {
  const first = from !== undefined && from > 0 ? from : undefined;
  return {
    kind: "read", file: fileName(path), more: 0,
    ...(count !== undefined && count > 0 ? { lines: [first ?? 1, (first ?? 1) + count - 1] as const } : {}),
  };
}

export const listFacts = (where: unknown): CallFacts => ({ kind: "list", where: place(text(where)) });
export const searchFacts = (what: unknown, where: unknown): CallFacts => ({ kind: "search", what: label(what, 120), where: place(text(where)) });

export function editFacts(diff: DiffModel | undefined, path?: unknown): CallFacts {
  const files = (diff?.files ?? []).map((file): EditedFile => ({
    file: fileName(file.path),
    ...(file.hunks.length || file.added || file.removed ? { added: file.added, removed: file.removed } : {}),
  }));
  return { kind: "edit", files: files.length ? files : text(path) ? [{ file: fileName(path) }] : [], more: diff?.filesTruncated === true };
}

export function webFacts(query: unknown, address: unknown): CallFacts {
  const url = text(address).trim();
  let shown = url;
  try {
    const parsed = new URL(url);
    shown = `${parsed.host}${parsed.pathname}`.replace(/\/$/, "");
  } catch { /* shown as written */ }
  return { kind: "web", query: label(query), address: label(shown, 120) };
}

/** `mcp__server__tool` in either engine. */
export function mcpFacts(tool: string): CallFacts | null {
  const identity = tool.startsWith("mcp__") ? tool.slice(5) : "";
  const at = identity.indexOf("__");
  return at > 0 && at < identity.length - 2 ? { kind: "mcp", server: label(identity.slice(0, at), 60), tool: label(identity.slice(at + 2), 80) } : null;
}

/* ------------------------------------------------------------- commands */

/** One simple command's words, or null for anything a shell would interpret:
    a second command, a redirection, a substitution, an expansion. */
function words(command: string): string[] | null {
  if (command.length > 1_000) return null;
  const out: string[] = [];
  let word = "";
  let open = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (ch === "'" || ch === '"') {
      const end = command.indexOf(ch, i + 1);
      if (end < 0) return null;
      const quoted = command.slice(i + 1, end);
      if (ch === '"' && /[\\$`]/.test(quoted)) return null;
      word += quoted;
      open = true;
      i = end;
    } else if (/\s/.test(ch)) {
      if (ch === "\n") return null;
      if (open) out.push(word);
      word = "";
      open = false;
    } else if (/[|&;<>()`$\\{}*?#]/.test(ch)) return null;
    else {
      word += ch;
      open = true;
    }
  }
  if (open) out.push(word);
  return out;
}

const RG_VALUE = /^(?:-[A-Za-z]*[gtTABCmeEdjM]|--(?:glob|type|type-not|after-context|before-context|context|max-count|max-depth|max-columns|regexp|include|exclude|exclude-dir))$/;

function searchCommand(name: string, args: string[]): CallFacts | null {
  const plain: string[] = [];
  let pattern: string | null = null;
  let files = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") { plain.push(...args.slice(i + 1)); break; }
    if (arg === "--files") files = true;
    else if (RG_VALUE.test(arg) && !(name !== "rg" && /^-[A-Za-z]*[EdjMgtT]$/.test(arg) && !/d$/.test(arg))) {
      if (/e$|regexp/.test(arg)) pattern ??= args[i + 1] ?? "";
      i += 1;
    } else if (!arg.startsWith("-")) plain.push(arg);
  }
  if (files) return name === "rg" ? listFacts(plain.length === 1 ? plain[0] : "") : null;
  const what = pattern ?? plain.shift();
  return what ? searchFacts(what, plain.length === 1 ? plain[0] : "") : null;
}

/** What a simple shell command does when it only reads, lists or searches: the
    same facts the other engine's own tool gives. Null keeps it a command. */
function readingCommand(command: string): CallFacts | null {
  const clean = cleanShellCommand(command.slice(0, SOURCE_MAX));
  /* `… | head -80` only shortens what the first command shows. */
  const parsed = words(clean.replace(/\s*2>\s*\/dev\/null/g, "").replace(/\s*\|\s*(?:head|tail)(?:\s+-n?\s*\d+)?\s*$/, ""));
  if (!parsed?.length) return null;
  const [name, ...args] = parsed as [string, ...string[]];
  if (name === "rg" || name === "grep") return searchCommand(name, args);
  if (name === "git" && args[0] === "grep") return searchCommand("grep", args.slice(1));
  const plain = args.filter((arg) => !arg.startsWith("-"));
  if (name === "ls" || name === "tree") return plain.length <= 1 ? listFacts(plain[0]) : null;
  if (name === "find" && !args.some((arg) => /^-(?:exec|execdir|ok|delete|fprint)/.test(arg))) return args.length && !args[0]!.startsWith("-") ? listFacts(args[0]) : null;
  if (name === "sed") {
    const range = args.length === 3 && args[0] === "-n" ? /^(\d+)(?:,(\d+))?p$/.exec(args[1]!) : null;
    return range ? readFacts(args[2], Number(range[1]), Number(range[2] ?? range[1]) - Number(range[1]) + 1) : null;
  }
  if (name === "cat" || name === "nl") {
    if (!plain.length) return null;
    return { kind: "read", file: fileName(plain[0]), more: plain.length - 1 };
  }
  if (name === "head" || name === "tail") {
    const joined = args.join(" ");
    const count = /^-(?:n\s*)?(\d+)\s+(\S+)$/.exec(joined);
    if (count) return name === "head" ? readFacts(count[2], 1, Number(count[1])) : readFacts(count[2]);
    return args.length === 1 && plain.length === 1 ? readFacts(plain[0]) : null;
  }
  return null;
}

export function commandFacts(command: unknown, note?: unknown): CallFacts {
  const source = text(command);
  const said = label(note);
  return readingCommand(source) ?? { kind: "command", command: humanCommand(source), ...(said ? { note: said } : {}) };
}
