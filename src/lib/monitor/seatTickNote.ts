import type { SeatTickSettingsActor } from "./seatTickSettings";

/* Where each line of the standing monitor note came from (#5047). A seat once
 * wrote its own reading of a conditional answer into the note, and every later
 * seat obeyed it as the operator's ban.
 *
 * `monitorPrompt` stays the note: one text, read and written as before. The
 * lines stand beside it and count only while they spell that exact text, so a
 * note from before them, or one an older release rewrote, reads as text of
 * unrecorded origin and loses nothing. */

export type SeatTickNoteOrigin = "operator" | "decision" | "conclusion";
export const SEAT_TICK_NOTE_ORIGINS: readonly SeatTickNoteOrigin[] = ["operator", "decision", "conclusion"];
export const SEAT_TICK_NOTE_SOURCE_LIMIT = 200;

export interface SeatTickNoteLine {
  text: string;
  /** Null when nothing recorded who wrote the line. */
  author: SeatTickSettingsActor | null;
  at: string | null;
  origin: SeatTickNoteOrigin | null;
  /** The message, form or link an order or a decision was taken from. */
  source?: string;
}

type Note = { monitorPrompt: string | null; monitorPromptLines?: SeatTickNoteLine[] };

const AUTHORS = ["gateway", "manager", "legatus", "agent", "unidentified"];

function validLine(line: SeatTickNoteLine): boolean {
  return typeof line?.text === "string" && !line.text.includes("\n")
    && (line.at === null || (typeof line.at === "string" && line.at.length <= 40 && Number.isFinite(Date.parse(line.at))))
    && (line.author === null || (typeof line.author === "object" && AUTHORS.includes(line.author.kind)))
    && (line.origin === null || SEAT_TICK_NOTE_ORIGINS.includes(line.origin))
    && (line.source === undefined || (typeof line.source === "string" && line.source.length <= SEAT_TICK_NOTE_SOURCE_LIMIT && !line.source.includes("\n")));
}

export function seatTickNoteLines({ monitorPrompt, monitorPromptLines }: Note): SeatTickNoteLine[] {
  if (!monitorPrompt) return [];
  if (Array.isArray(monitorPromptLines) && monitorPromptLines.every(validLine)
    && monitorPromptLines.map(line => line.text).join("\n") === monitorPrompt) return monitorPromptLines;
  return monitorPrompt.split("\n").map(text => ({ text, author: null, at: null, origin: null }));
}

/** The lines as a row stores them: absent while no line has a recorded origin. */
export function storedSeatTickNoteLines(note: Note): { monitorPromptLines?: SeatTickNoteLine[] } {
  const lines = seatTickNoteLines(note);
  return lines.some(line => line.author || line.origin) ? { monitorPromptLines: lines } : {};
}

/** The note after a write of its whole text. A line that stands keeps who wrote
    it, when and why; a new or changed one belongs to this write. */
export function replaceSeatTickNote(note: Note, text: string | null, write: { author: SeatTickSettingsActor; at: string; origin: SeatTickNoteOrigin | null; source?: string }): SeatTickNoteLine[] {
  if (!text) return [];
  const before = seatTickNoteLines(note);
  const held = new Map<string, SeatTickNoteLine[]>();
  for (const line of before) held.set(line.text, [...(held.get(line.text) ?? []), line]);
  // A writer that copied the note off a wake sends its origin labels back.
  const labels = new Set(before.map(noteLineLabel));
  return text.split("\n").filter(line => !labels.has(line) || held.has(line))
    .map(line => held.get(line)?.shift() ?? { text: line, ...write });
}

/** A note line the operator removes, named by its place and what it records. */
export interface SeatTickNoteLineRemoval { index: number; text: string; at: string | null }

export const SEAT_TICK_NOTE_REMOVAL_STALE = "a line to remove from the standing note is no longer stored as the panel read it. Nothing was stored — check the note and try again";

export function removeSeatTickNoteLines(note: Note, removals: unknown): { ok: true; lines: SeatTickNoteLine[] } | { ok: false; error: string } {
  if (!Array.isArray(removals) || !removals.length || removals.some(entry => !entry || typeof entry !== "object" || !Number.isInteger(entry.index)
    || typeof entry.text !== "string" || (entry.at !== null && typeof entry.at !== "string"))) {
    return { ok: false, error: "removeNoteLines must be a list of { index, text, at } naming stored note lines" };
  }
  const lines = seatTickNoteLines(note);
  const indexes = new Set<number>();
  for (const { index, text, at } of removals as SeatTickNoteLineRemoval[]) {
    const line = lines[index];
    if (indexes.has(index) || !line || line.text !== text || line.at !== at) return { ok: false, error: SEAT_TICK_NOTE_REMOVAL_STALE };
    indexes.add(index);
  }
  return { ok: true, lines: lines.filter((_, index) => !indexes.has(index)) };
}

/** The lines a seat or an agent concluded by itself, each with its stored index. */
export function seatTickNoteConclusions(note: Note): (SeatTickNoteLine & { index: number })[] {
  return seatTickNoteLines(note).map((line, index) => ({ ...line, index }))
    .filter(line => line.origin === "conclusion" && line.text.trim());
}

/** The operator's own browser. The operator's root agent session is `gateway`
    too and names its conversation: what it infers is no order of theirs. */
export function noteWrittenByOperator(author: SeatTickSettingsActor | null): boolean {
  return author?.kind === "gateway" && author.conversationId === null;
}

function writer(author: SeatTickSettingsActor | null): string {
  if (author?.kind === "manager") return author.seatEpoch === null ? "seat" : `seat epoch ${author.seatEpoch}`;
  if (noteWrittenByOperator(author)) return "operator";
  return author?.kind === "legatus" ? "Legatus" : "an agent session";
}

/** One bracketed line that says where the lines under it came from. */
function noteLineLabel(line: SeatTickNoteLine): string {
  const at = line.at ? `, ${line.at.slice(0, 10)}` : "";
  const source = line.source ? `: ${line.source}` : "";
  if (line.origin === null) return "[Origin not recorded]";
  if (line.origin === "conclusion") return `[Own conclusion of ${writer(line.author)}${at}; no order of the operator]`;
  if (noteWrittenByOperator(line.author)) return line.origin === "operator" ? `[Operator${at}]` : `[Decision${at}${source}]`;
  return line.origin === "operator" ? `[Operator's order, noted by ${writer(line.author)}${at}${source}]`
    : `[Decision, noted by ${writer(line.author)}${at}${source}; it settles its own question only]`;
}

/** The note as a wake carries it: each run of lines under its origin. A note
    with no recorded origin is its own text, byte for byte. */
export function renderSeatTickNote(note: Note): string | null {
  const lines = seatTickNoteLines(note);
  if (!lines.some(line => line.origin)) return note.monitorPrompt;
  let previous = "";
  return lines.flatMap(line => {
    const label = line.text.trim() ? noteLineLabel(line) : previous;
    if (label === previous) return [line.text];
    previous = label;
    return [label, line.text];
  }).join("\n");
}

/** Origins for a reader that already holds the text: runs of zero-based line
    numbers, so a full read does not carry the note twice. */
export function seatTickNoteOrigins(note: Note): { lines: string; origin: SeatTickNoteOrigin | null; author?: string; at?: string; source?: string }[] {
  const lines = seatTickNoteLines(note);
  if (!lines.some(line => line.origin)) return [];
  const runs: { from: number; to: number; key: string; line: SeatTickNoteLine }[] = [];
  lines.forEach((line, index) => {
    const key = JSON.stringify([line.origin, line.author, line.at, line.source]);
    const last = runs.at(-1);
    if (last?.key === key) last.to = index;
    else runs.push({ from: index, to: index, key, line });
  });
  return runs.map(({ from, to, line }) => ({ lines: from === to ? `${from}` : `${from}-${to}`,
    origin: line.origin, ...(line.author ? { author: writer(line.author) } : {}), ...(line.at ? { at: line.at } : {}), ...(line.source ? { source: line.source } : {}) }));
}
