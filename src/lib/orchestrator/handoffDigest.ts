import fs from "node:fs";
import path from "node:path";

import type { HeadlessSpawnAvailability } from "@/lib/accounts/contracts";
import { CODEX_LUNA_MODEL } from "@/lib/agent/models";
import { statePath } from "@/lib/configDir";
import type { HeadlessCodexRunRequest, HeadlessRunResult } from "@/lib/agent/headless";
import { resolveSpawnRole, roleSpawnPrompt } from "@/lib/roles/registry";
import { loadRoleDefinitionsOrDefaults } from "@/lib/roles/store";
import { MAX_STRUCTURED_TEXT_BYTES } from "@/lib/runtime/structuredContent";
import { hardenedRedact } from "@/lib/view/compactText";

import { handoffTextPath, seatTextLink } from "./seatText";
import { orchestratorMandateForDelivery, ORCHESTRATOR_ROLE_TABLE_HEADING, withoutRoleTable } from "./prompt";

/* Bounded rotation handoffs (issue #1067).
 *
 * Rotation used to append a fresh handoff section to the incumbent's FULL
 * mandate, so every rotation grew the successor's mandate monotonically until
 * the designation crossed the 32000-byte structured envelope and died —
 * leaving a pending intent nobody could clear, because every retry recomposed
 * the same oversized text.
 *
 * The successor mandate is now composed from three bounded pieces: the CORE
 * mandate (everything before the first handoff section), ONE compact
 * "Rotation history" section standing in for every prior handoff, and the
 * fresh handoff for this rotation. The history is a headless summary when the
 * summarizer answers in time and a deterministic verbatim tail when it does
 * not — rotation never blocks on it. Whatever the history costs, the compose
 * step measures the delivered text against the envelope minus the launch
 * overhead and reserves file links for shortened sections before the seat
 * command creates any durable intent.
 */

/** The literal heading a rotation handoff section carries, and the split
    boundary the next rotation recognizes it by. */
export const HANDOFF_HEADING = "## Handoff from your predecessor (rotation)";
/** The one section that replaces every prior handoff. */
export const HISTORY_HEADING = "## Rotation history";
/** Digest and deterministic fallback share this budget, so the history
    section costs the same whichever produced it. */
export const HISTORY_BUDGET_BYTES = 4_096;
/** AC 3: how many prior handoffs the fallback keeps verbatim, newest first. */
export const FALLBACK_HANDOFF_COUNT = 2;
export const PREDECESSOR_REPORT_CAP_BYTES = 6_000;
export const SUMMARY_INPUT_CAP_BYTES = 48_000;
/** One bounded try. Rotation waits at most this long for a nicer history. */
export const HANDOFF_DIGEST_TIMEOUT_MS = 75_000;

const DIGEST_EFFORT = "low";
const TRUNCATION_SUFFIX = " …[truncated]";
const INLINE_NOTE_LIMIT = 2_000;

function notesBlock(notes: string): string {
  const lines = normalizeLineEndings(notes).split("\n").length;
  return `Notes from the caller (${lines} ${lines === 1 ? "line" : "lines"}):\n${notes}`;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Truncate by code points so a multibyte tail can never overshoot the byte
    bound, marking the cut when one happened. */
function truncateToBytes(value: string, maxBytes: number): { value: string; truncated: boolean; codePoints: number } {
  if (byteLength(value) <= maxBytes) return { value, truncated: false, codePoints: [...value].length };
  const suffixBytes = byteLength(TRUNCATION_SUFFIX);
  let bytes = 0;
  let codePoints = 0;
  let output = "";
  for (const point of value) {
    const pointBytes = byteLength(point);
    if (bytes + pointBytes + suffixBytes > maxBytes) break;
    output += point;
    bytes += pointBytes;
    codePoints += 1;
  }
  return output
    ? { value: `${output}${TRUNCATION_SUFFIX}`, truncated: true, codePoints }
    : { value: "", truncated: true, codePoints: 0 };
}

/**
 * A section boundary is compared as a whole line, so the line endings have to
 * agree first: a mandate that made a round trip through a CRLF surface splits
 * into `"## Rotation history\r"` lines that match no heading, the split finds
 * no sections, and every stacked handoff survives as "core" — the exact
 * stacking this module exists to remove. CRLF and lone CR collapse to LF
 * before any comparison or rendering.
 */
export function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

/**
 * Marker hygiene: any text that carries its own Markdown heading would become
 * a section boundary for the NEXT rotation's split, and one stray line would
 * resurrect the stacking this module exists to remove. Headings become list
 * items before anything is rendered.
 *
 * This runs over every piece of the fresh block that is not composed here —
 * the digest, prior handoff bodies and board task text. Fresh notes have a
 * line count instead, so headings in them survive verbatim. Any input can
 * contain a line reading `## Rotation history`. The core mandate is exempt on
 * purpose: it is the operator's own prose, its real headings must survive, and
 * `splitMandate` has already proved it holds neither reserved heading.
 */
export function normalizeMarkers(value: string): string {
  return normalizeLineEndings(value).replace(/^#{1,6}[ \t]+/gm, "- ");
}

/* What a rotation told its own successor about a designation still pending
   (#5490). `runOrchestratorRotation` writes the first form; the other two are
   the full and the short handoff opening it wrote before the text was a part of
   its own, and the last of them also names the seat being replaced. */
const PENDING_CALL = String.raw`get_orchestrator\(\{.*\}\)`;
const PENDING_RECHECK = String.raw`every [\d.]+ s, [\d.]+ times at most; otherwise end your turn\.`;
const PENDING_DESIGNATION = new RegExp(`^(?:${[
  String.raw`Your designation is pending: \S+ keeps the seat until yours commits\. Change nothing until ${PENDING_CALL} answers designation\.state committed; on pending or unknown ask again ${PENDING_RECHECK} A later commit wakes you\.`,
  String.raw`This is pending; it keeps the seat until yours commits\. First call ${PENDING_CALL}: designation\.state committed means the seat is yours; on pending or unknown change nothing and ask again ${PENDING_RECHECK} A later commit wakes you\.`,
  String.raw`(You replace \S+ for .+), pending: it keeps the seat until yours commits\. Change nothing until ${PENDING_CALL} answers designation\.state committed; on pending or unknown ask again ${PENDING_RECHECK}`,
].join("|")})$`);
/** The same paragraph where an earlier fallback cut its quotation short in it. */
const PENDING_DESIGNATION_CUT = /^(?:Your designation is pending: |This is pending; it keeps the seat |(You replace \S+ for .+), pending: it keeps the seat ).*( …\[truncated\])$/;

/** A quoted handoff, or a history that quotes some, without the paragraph that
    told its own reader to wait for its designation. That request is over: a
    later successor asking about it is told `abandoned` and would end its turn.
    Only the opening of a handoff is looked at, so a caller's note that repeats
    the paragraph stays like every other word. */
export function withoutPendingDesignation(quoted: string): string {
  let opening = 2;
  return quoted.split("\n\n").flatMap((paragraph) => {
    const label = /^(?:#{1,6}|-) Earlier handoff\n/.exec(paragraph)?.[0] ?? "";
    if (label) opening = 2;
    if (opening-- <= 0) return [paragraph];
    const kept = paragraph.slice(label.length)
      .replace(PENDING_DESIGNATION, (_, replaces?: string) => replaces ? `${replaces}.` : "")
      .replace(PENDING_DESIGNATION_CUT, (_, replaces: string | undefined, cut: string) => `${replaces ?? ""}${cut}`.trimStart());
    return kept || label ? [`${label}${kept}`.trimEnd()] : [];
  }).join("\n\n");
}

export interface SplitMandate {
  /** Everything before the first history/handoff section. */
  core: string;
  /** The previous rotation-history body, heading removed. */
  history: string | null;
  /** Prior handoff bodies, oldest first, headings removed. Neither of these
      repeats an earlier successor's pending designation. */
  handoffs: string[];
}

/**
 * Split a mandate on its section boundaries. A boundary is a line equal to a
 * section heading — after line endings are normalized, so a mandate that made a
 * round trip through a CRLF surface still splits — and `### ` sub-headings
 * inside a body (the fallback renders them) never split. Applied to whichever
 * base the rotation uses (the request's mandate or the incumbent's stored one),
 * because the desktop rotate draft prefills its textarea from the stored
 * mandate and posts the stacked text back explicitly.
 */
export function splitMandate(mandate: string): SplitMandate {
  const core: string[] = [];
  const historyParts: string[] = [];
  const handoffs: string[] = [];
  let kind: "history" | "handoff" | null = null;
  let body: string[] = [];
  const close = (): void => {
    const section = withoutPendingDesignation(body.join("\n").trim());
    if (section) {
      if (kind === "history") historyParts.push(section);
      else if (kind === "handoff") handoffs.push(section);
    }
    body = [];
  };
  let noteLines = 0;
  for (const line of normalizeLineEndings(mandate).split("\n")) {
    if (noteLines > 0) {
      body.push(line);
      noteLines--;
      continue;
    }
    if (kind === "handoff") {
      const count = /^Notes from the caller \((\d{1,4}) lines?\):$/.exec(line);
      if (count) noteLines = Number(count[1]);
    }
    if (line === HISTORY_HEADING || line === HANDOFF_HEADING) {
      close();
      kind = line === HISTORY_HEADING ? "history" : "handoff";
      continue;
    }
    if (kind === null) core.push(line);
    else body.push(line);
  }
  close();
  return {
    core: core.join("\n").trimEnd(),
    /* A malformed mandate carrying several history sections collapses into
       one; the next split then sees exactly one boundary of each kind. */
    history: historyParts.length ? historyParts.join("\n\n") : null,
    handoffs,
  };
}

/** Where the successor finds the board (docs/design/board-maintenance-report.md
    §5.5). The handoff used to list up to twelve open tasks by title and status;
    the report lists every open task with its state, and the bytes that list
    took pay for the mandate section that says how to read it. */
export const HANDOFF_BOARD_REPORT_POINTER = "The board maintenance report, a separate message Delegatus sends after this mandate, lists this project's open tasks and their state.";

/** The fresh handoff, in pieces, so compose can trim the caller's notes
    without re-deriving the rest. */
export interface HandoffParts {
  /** What a successor may do before its designation commits (#5490). It counts
      in the budget and always travels inline: a reader that cannot open a link
      still has to know that it must wait. */
  designation?: string;
  header: string[];
  /** Shorter predecessor instructions when the link needs the room. */
  compactHeader?: string[];
  tasks: string | null;
  notes: string | null;
}

export interface ComposeInput {
  project: string;
  core: string;
  /** Rendered digest or fallback body, already within HISTORY_BUDGET_BYTES. */
  history: string | null;
  handoff: HandoffParts;
  /** Whole launch envelope, including the resolved spawn role when supplied. */
  budgetBytes: number;
  roleTable?: string | null;
  spawnRole?: SeatRole;
  /** Measure the same table the intent will freeze, including a file link. */
  deliver: (mandate: string, roleTable: string | null) => string;
}

type SeatRole = { role: "orchestrator" | "legatus"; scaffold: string };

type LinkedRotation = NonNullable<import("./seatRecords").OrchestratorSeat["linkedRotation"]>;

interface ComposedMandate {
  kind: "fits";
  mandate: string;
  roleTable: string | null;
  linkedRotation?: LinkedRotation;
  files: string[];
  bytes: number;
  historyDropped: boolean;
  notesTruncatedTo: number | null;
}

export type ComposeOutcome =
  | ComposedMandate
  | { kind: "too_large"; bytes: number; budgetBytes: number };

const ROTATION_RESERVE_BYTES = 128;

/** Keep the complete core in the seat even when only the link can travel. */
export function linkedRotationText(mandate: string, mode: LinkedRotation): string {
  return mode === "with-core" ? mandate : mandate.slice(mandate.lastIndexOf(HANDOFF_HEADING));
}

/** The spawn renderer can add fallback rules to a link-only message. */
export function rotationPreflight(text: string, role: SeatRole | null, mode?: LinkedRotation): MandatePreflight {
  const overhead = role && mode !== "file" ? scaffoldBytes(role) : 0;
  const launch = roleSpawnPrompt(role, text.trim(), mode === "file");
  return deliveryPreflight(byteLength(launch) - overhead, overhead);
}

/** First try the unchanged rendering. Only overflow spends the reserve and
 * moves sections to files. A successful candidate owns exactly its links. The
 * pending designation is no such section: every candidate carries it. */
export function composeSuccessorMandate(input: ComposeInput): ComposeOutcome {
  const core = normalizeLineEndings(input.core);
  const { header, compactHeader, tasks, notes } = input.handoff;
  const designation = input.handoff.designation && normalizeMarkers(input.handoff.designation);
  const fullHeader = header.join("\n\n");
  const history = input.history && normalizeMarkers(input.history);
  const spawnRole = input.spawnRole ?? null;
  const budget = input.budgetBytes - ROTATION_RESERVE_BYTES;
  const files: string[] = [];
  function link(body: string): string {
    return seatTextLink(handoffTextPath(input.project, body));
  }

  let historyBody = history && `${HISTORY_HEADING}\n${history}`;
  let historyLink = "";
  const originalInstructions = header.map(normalizeMarkers).join("\n\n");
  let instructions = originalInstructions;
  let board = tasks && normalizeMarkers(tasks);
  let roleTable = input.roleTable ?? null;
  let kept: number | null = null;
  let note = notes;
  let noteRewritten = false;
  function measure(limit = budget): ComposedMandate | null {
    const block = [HANDOFF_HEADING, designation, instructions, board, note && notesBlock(note), historyLink]
      .filter(Boolean).join("\n\n");
    const mandate = [core, ...(historyBody ? [historyBody] : []), block].join("\n\n");
    const delivered = input.deliver(mandate, roleTable);
    const { bytes, overhead } = rotationPreflight(delivered, spawnRole);
    noteRewritten = !!note && !delivered.includes(notesBlock(note));
    if (bytes + overhead > limit || noteRewritten) return null;
    return { kind: "fits", mandate, roleTable, files, bytes,
      historyDropped: !!history && !historyBody, notesTruncatedTo: kept };
  }

  const longNote = !!notes && notes.length > INLINE_NOTE_LIMIT;
  const preview = notes ? Array.from(notes.slice(0, 512)).slice(0, 256) : [];
  const noteLink = notes ? link(notes) : "";
  if (longNote) {
    files.push(notes);
    kept = preview.length;
    note = preview.join("") + "…" + noteLink;
    if (compactHeader) instructions = compactHeader.map(normalizeMarkers).join("\n\n");
  }
  const full = measure(input.budgetBytes);
  if (full) return full;

  // The legacy long-note preview used compact instructions. Keep a fitting
  // launch byte-identical, but start overflow reduction with the full header.
  instructions = originalInstructions;

  if (history && input.history) {
    historyBody = null;
    historyLink = "Earlier history" + link(input.history);
    files.push(input.history);
    const fresh = measure();
    if (fresh) return fresh;
  }
  // Keep short orders verbatim when a pointer would only cost more.
  if (notes && (noteRewritten || longNote || byteLength(notes) > byteLength("…" + noteLink))) {
    if (!longNote) files.push(notes);
    for (let count = preview.length; ; count = Math.floor(count / 2)) {
      kept = count;
      note = preview.slice(0, count).join("") + "…" + noteLink;
      const shorter = measure();
      if (shorter) return shorter;
      if (count === 0) break;
    }
  }
  if (tasks && board) {
    const pointer = "Tasks" + link(tasks);
    if (byteLength(pointer) < byteLength(board)) {
      board = pointer;
      files.push(tasks);
      const shorter = measure();
      if (shorter) return shorter;
    }
  }
  if (fullHeader) {
    const pointer = "Predecessor instructions" + link(fullHeader);
    if (byteLength(pointer) < byteLength(instructions)) {
      files.push(fullHeader);
      if (compactHeader) {
        instructions = [...compactHeader.map(normalizeMarkers), pointer].join("\n\n");
        const shorter = measure();
        if (shorter) return shorter;
      }
      instructions = pointer;
      const shorter = measure();
      if (shorter) return shorter;
    }
  }
  if (roleTable) {
    files.push(roleTable);
    roleTable = ORCHESTRATOR_ROLE_TABLE_HEADING + link(roleTable);
    const shorter = measure();
    if (shorter) return shorter;
  }

  // Even the links or the directives added to bespoke mandates may overflow.
  // One file carries the complete delivery and the caller's verbatim notes.
  // The refreshed table and even the spawn scaffold can travel in the file.
  // Only the operator's core needs to fit the full envelope on its own.
  // The pending designation stays out of it: every format carries that inline,
  // and a later successor may still open the file after the request is over.
  const linkedCore = withoutRoleTable(core);
  const bytes = byteLength(linkedCore);
  if (bytes > input.budgetBytes) return { kind: "too_large", bytes, budgetBytes: input.budgetBytes };
  const complete = [input.deliver(core, input.roleTable ?? null), history, HANDOFF_HEADING,
    fullHeader, tasks, notes && notesBlock(notes)].filter(Boolean).join("\n\n");
  function linked(body: string, mode: LinkedRotation): ComposedMandate | null {
    const mandate = [linkedCore, HANDOFF_HEADING, ...(designation ? [designation] : []),
      "Read the complete mandate, rules and handoff before acting." + link(body)].join("\n\n");
    const text = linkedRotationText(mandate, mode);
    const size = rotationPreflight(text, spawnRole, mode);
    if (size.bytes + size.overhead > budget) return null;
    return { kind: "fits", mandate, linkedRotation: mode, roleTable: null, files: [body],
      bytes: size.bytes,
      historyDropped: !!history, notesTruncatedTo: notes ? 0 : null };
  }
  const ordinary = linked(complete, "with-core") ?? linked(complete, "link-only");
  if (ordinary) return ordinary;

  // Even the link triggers fallback rules. Freeze those and the rendered
  // scaffold in the same file. Only the safety fences travel with the link.
  const file = linked([roleSpawnPrompt(spawnRole, ""), complete].filter(Boolean).join("\n\n"), "file");
  if (!file) throw new Error("rotation file link and safety fences exceed the launch budget");
  return file;
}

/** Normalize and bound a digest body, so the history section costs the same
    whether a model or the fallback wrote it. */
export function boundHistoryBody(value: string): string | null {
  const normalized = normalizeMarkers(value).trim();
  if (!normalized) return null;
  return truncateToBytes(normalized, HISTORY_BUDGET_BYTES).value || null;
}

/**
 * AC 3: the summarizer is unavailable, slow, broken, or over budget — keep the
 * newest N handoffs verbatim (then the previous digest if room remains) inside
 * the same byte budget. A pure function of the incumbent's mandate and the
 * reason, so a rotation that falls back is fully reproducible.
 */
export function fallbackHistory(priorHistory: string | null, priorHandoffs: string[], reason: string): string | null {
  const newestFirst = [...priorHandoffs].reverse().slice(0, FALLBACK_HANDOFF_COUNT)
    .map((body) => ({ label: "### Earlier handoff", body }));
  const candidates = [
    ...newestFirst,
    ...(priorHistory ? [{ label: "### Earlier rotation history", body: priorHistory }] : []),
  ];
  if (!candidates.length) return null;
  const lead = `(verbatim — summarizer ${reason})`;
  let remaining = HISTORY_BUDGET_BYTES - byteLength(lead);
  const kept: { label: string; body: string }[] = [];
  for (const candidate of candidates) {
    const overhead = byteLength(`\n\n${candidate.label}\n`);
    if (remaining - overhead <= 0) continue;
    const body = truncateToBytes(normalizeMarkers(candidate.body).trim(), remaining - overhead).value;
    if (!body) continue;
    kept.push({ label: candidate.label, body });
    remaining -= overhead + byteLength(body);
  }
  if (!kept.length) return null;
  /* Rendered oldest-first, the order the successor reads them in. */
  return [lead, ...kept.reverse().map((piece) => `${piece.label}\n${piece.body}`)].join("\n\n");
}

/**
 * Bytes the launch path adds around the mandate. Spawn mode prepends the role
 * scaffold and a blank line before asserting the envelope; existing-mode
 * delivery asserts the delivered text alone.
 */
export function launchOverheadBytes(mode: "spawn" | "existing", roleParams: unknown, project = "", name: "orchestrator" | "legatus" = "orchestrator"): number {
  if (mode === "existing") return 0;
  return scaffoldBytes(rotationSpawnRole(name, roleParams, project));
}

export function rotationSpawnRole(name: SeatRole["role"], roleParams: unknown, project: string): SeatRole {
  const role = resolveSpawnRole({ role: name, project, roleParams: roleParams ?? (name === "legatus" ? {} : { mode: "standard" }) });
  return { role: name, scaffold: role.ok && role.value ? role.value.scaffold : "" };
}

function scaffoldBytes(role: SeatRole): number {
  return role.scaffold ? byteLength(role.scaffold) + 2 : 0;
}

export type MandatePreflight =
  | { ok: true; bytes: number; overhead: number }
  | { ok: false; bytes: number; overhead: number; bound: number; excess: number };

/**
 * AC 4: one bound decides — the delivery bound. Measured on exactly the text
 * spawn mode places after the scaffold and existing mode delivers, so a
 * mandate that passes here cannot fail the envelope assertion afterwards, and
 * one that fails never becomes a pending intent.
 */
export function mandatePreflight(mandate: string, mode: "spawn" | "existing", roleParams: unknown, project = ""): MandatePreflight {
  const overhead = launchOverheadBytes(mode, roleParams, project);
  const bytes = byteLength(orchestratorMandateForDelivery(mandate, loadRoleDefinitionsOrDefaults(project)));
  return deliveryPreflight(bytes, overhead);
}

export function deliveryPreflight(bytes: number, overhead: number): MandatePreflight {
  const excess = bytes + overhead - MAX_STRUCTURED_TEXT_BYTES;
  return excess > 0
    ? { ok: false, bytes, overhead, bound: MAX_STRUCTURED_TEXT_BYTES, excess }
    : { ok: true, bytes, overhead };
}

/** The actionable 413 body: what it measured, against what, and by how much. */
export function mandateTooLargeBody(refusal: Extract<MandatePreflight, { ok: false }>, part = "mandate"): Record<string, unknown> {
  return {
    error: `${part} is too large to deliver: ${refusal.bytes} bytes of mandate plus ${refusal.overhead} bytes of launch overhead exceeds the ${refusal.bound}-byte structured envelope by ${refusal.excess} bytes; shorten the ${part} by at least ${refusal.excess} bytes`,
    code: "mandate_too_large",
    bytes: refusal.bytes,
    overhead: refusal.overhead,
    bound: refusal.bound,
    excess: refusal.excess,
  };
}

export interface HandoffDigestRequest {
  /** Re-read at each await seam before admitting an autonomous helper. */
  autonomousAdmissionHeld?: () => boolean;
  project: string;
  /** Artifact directory name and headless run key. */
  clientRequestId: string;
  priorHistory: string | null;
  /** Oldest first, headings removed. */
  priorHandoffs: string[];
  predecessor: { path: string; engine: "claude" | "codex" } | null;
}

export type HandoffDigestFallbackReason =
  | "unavailable" | "exhausted" | "timeout" | "failed" | "empty" | "over_budget" | "error";

export type HandoffDigestOutcome =
  | { kind: "digest"; text: string }
  | { kind: "fallback"; reason: HandoffDigestFallbackReason };

export interface HandoffDigestRuntime {
  /** `project` fences the pick to that project's allowed accounts (#1279);
      an unbound project selects across every account, as it always did. */
  resolveAccount(project: string): HeadlessSpawnAvailability | Promise<HeadlessSpawnAvailability>;
  run(request: HeadlessCodexRunRequest): Promise<HeadlessRunResult>;
  readPredecessorReport(transcript: string, engine: "claude" | "codex"): string | null;
}

export const productionDigestRuntime: HandoffDigestRuntime = {
  /* Imported at call time: the seat command is on the request path of every
     designation, and nothing about it should drag the headless runner or the
     account manager into module load. */
  resolveAccount: async (project) => {
    const { accountManager } = await import("@/lib/accounts/manager");
    return accountManager.resolveHeadlessSpawn("codex", null, [], project);
  },
  run: async (request) => {
    const { runHeadlessCodexOnce } = await import("@/lib/agent/headless");
    return await runHeadlessCodexOnce(request);
  },
  readPredecessorReport: (transcript, engine) => lastAssistantReport(transcript, engine),
};

const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

/**
 * The predecessor's last visible report, from a bounded tail of its transcript.
 *
 * Read through an `O_NOFOLLOW` descriptor whose device/inode must still match
 * the path, the same discipline every other transcript reader here uses: a
 * seat rotation must not be talked into reading a file the transcript path was
 * swapped for. Both engines' row shapes are recognized — Claude writes
 * `type: "assistant"` with `message.content` parts, Codex writes
 * `payload.type: "agent_message"`.
 */
function lastAssistantReport(transcript: string, engine: "claude" | "codex"): string | null {
  let data: string;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(transcript, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) return null;
    const pathStat = fs.lstatSync(transcript);
    if (!pathStat.isFile() || pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) return null;
    const start = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(stat.size - start);
    fs.readSync(descriptor, buffer, 0, buffer.length, start);
    data = buffer.toString("utf8");
    /* A partial first row would parse as garbage; drop it. */
    if (start > 0) data = data.slice(data.indexOf("\n") + 1);
  } catch {
    return null;
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
  const lines = data.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(lines[index]!);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      row = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const message = engine === "claude" ? claudeAssistantText(row) : codexAssistantText(row);
    if (message?.trim()) return truncateToBytes(message.trim(), PREDECESSOR_REPORT_CAP_BYTES).value || null;
  }
  return null;
}

function claudeAssistantText(row: Record<string, unknown>): string | null {
  if (row.type !== "assistant") return null;
  const message = row.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  const content = (message as Record<string, unknown>).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  return content
    .flatMap((part) => (part && typeof part === "object" && !Array.isArray(part)
      && (part as Record<string, unknown>).type === "text"
      && typeof (part as Record<string, unknown>).text === "string"
      ? [(part as Record<string, unknown>).text as string]
      : []))
    .join("\n");
}

function codexAssistantText(row: Record<string, unknown>): string | null {
  const payload = row.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  return record.type === "agent_message" && typeof record.message === "string" ? record.message : null;
}

/* AC 2 asks for an IDENTITY-FREE digest, and an instruction in the prompt is
   not a filter: the material being compacted is transcript-derived, the model
   is free to quote it back, and whatever it writes is pasted into the
   successor's mandate and re-summarized at every later rotation — one leak
   becomes permanent. `hardenedRedact` covers credentials only, so these four
   identity classes are removed DETERMINISTICALLY, on the way in to the prompt
   and again on the way out of the model. Over-redaction is the intended
   failure mode: a digest of decisions, blockers and in-flight work needs none
   of these to be useful, and the fresh handoff — which is not summarized —
   still carries the predecessor's real transcript path. */
const EMAIL_ADDRESS = new RegExp(
  String.raw`[A-Za-z0-9._%+-]+@` + String.raw`[A-Za-z0-9.-]+\.[A-Za-z]{2,}`,
  "g",
);
/** The owner segment of a code-hosting URL is an account handle. */
const FORGE_OWNER = /\b((?:github|gitlab)\.com\/|bitbucket\.org\/)[A-Za-z0-9][A-Za-z0-9-]{0,38}/gi;
const AT_HANDLE = /(^|[^A-Za-z0-9_@/])@[A-Za-z0-9][A-Za-z0-9._-]{1,38}/g;
const HOME_RELATIVE_PATH = /~\/[^\s"'`)\],;]*/g;
/** Anything rooted in a real filesystem root, plus any absolute path three or
    more segments deep — which catches an arbitrary checkout layout while
    leaving two-segment API routes (`/api/board`) readable. */
const ROOTED_PATH = /(?<![A-Za-z0-9_~:/])\/(?:home|Users|root|tmp|var|etc|opt|srv|mnt|media|app|workspace|private|data|usr|proc|dev)\/[^\s"'`)\],;]*/g;
const DEEP_PATH = /(?<![A-Za-z0-9_~:/])\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[^\s"'`)\],;]*/g;
/** A prefixed record id, recognized by the digits every minted one carries —
    so `agent_registry` and `account_manager` stay readable. Whatever this
    misses, the UUID rule below still empties: the prefix alone names nobody. */
const OPAQUE_ID = /\b(?:conversation|session|launch|thread|run|acct|account|agent)_(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{6,}\b/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** Deterministic identity floor for the digest: emails, account handles,
    filesystem paths and opaque record ids, whoever wrote the text. */
export function identityRedact(value: string): string {
  return value
    .replace(EMAIL_ADDRESS, "[redacted-email]")
    .replace(FORGE_OWNER, "$1[redacted-handle]")
    .replace(AT_HANDLE, "$1[redacted-handle]")
    .replace(HOME_RELATIVE_PATH, "[redacted-path]")
    .replace(ROOTED_PATH, "[redacted-path]")
    .replace(DEEP_PATH, "[redacted-path]")
    .replace(OPAQUE_ID, "[redacted-id]")
    .replace(UUID, "[redacted-id]");
}

/** Credentials and identities, in that order: the whole filter every piece of
    summarizer input and the model's own output passes through. */
function redactForDigest(value: string): string {
  return identityRedact(hardenedRedact(value));
}

export const DIGEST_INSTRUCTIONS = `You are compacting the rotation history of a project manager agent's mandate. Write a digest of the material below for the manager's successor. Use exactly these three headings and short bullet points under each:

Decisions:
Blockers:
In flight:

Rules: at most 3500 bytes in total. Keep only what the successor needs to act: decisions already made, blockers still open, and work in flight with its current state. Never include names, account handles, email addresses, tokens, or file paths. Do not use Markdown headings starting with "#". Do not run commands or read files; everything you need is below. Output the digest only — no preamble, no closing remarks. Decisions means the operator's decisions about the product, its scope and the project's settings; leave out rules about how to run agents, which the successor's mandate already carries.`;

/** Every piece of transcript-derived text is redacted before it enters the
    prompt, and the oldest handoffs drop out first when the input is too big —
    the previous digest already covers them. */
function digestPrompt(request: HandoffDigestRequest, report: string | null): string {
  const history = request.priorHistory ? redactForDigest(request.priorHistory).trim() : null;
  const tail = report ? redactForDigest(report).trim() : null;
  const handoffs = request.priorHandoffs.map((body) => redactForDigest(body).trim()).filter(Boolean);
  let total = byteLength(history ?? "") + byteLength(tail ?? "") + handoffs.reduce((sum, body) => sum + byteLength(body), 0);
  let oldest = 0;
  while (oldest < handoffs.length && total > SUMMARY_INPUT_CAP_BYTES) {
    total -= byteLength(handoffs[oldest]!);
    oldest += 1;
  }
  const kept = handoffs.slice(oldest);
  return [
    DIGEST_INSTRUCTIONS,
    `=== Previous rotation history ===\n${history ?? "(none)"}`,
    `=== Earlier handoffs, oldest first ===\n${kept.length
      ? kept.map((body, index) => `--- handoff ${index + 1} ---\n${body}`).join("\n\n")
      : "(none)"}`,
    `=== Predecessor's last report ===\n${tail ?? "(unavailable)"}`,
  ].join("\n\n");
}

/**
 * AC 2: one bounded headless Codex turn on the general-purpose model, through
 * the flows runner's own account, process-group and artifact discipline
 * (empty MCP server table via --ignore-user-config, single-agent, read-only
 * sandbox, killed as a group when the timer fires).
 *
 * One account, one attempt: a rotation must not wait on account rotation for a
 * summary it can approximate deterministically, so every unhappy answer —
 * no capacity, timeout, non-zero exit, empty or over-budget output — resolves
 * to a fallback reason instead of an error the caller has to interpret.
 */
export async function summarizeHandoffsHeadless(
  request: HandoffDigestRequest,
  runtime: HandoffDigestRuntime = productionDigestRuntime,
): Promise<HandoffDigestOutcome> {
  if (request.autonomousAdmissionHeld?.()) return { kind: "fallback", reason: "unavailable" };
  const availability = await runtime.resolveAccount(request.project);
  if (request.autonomousAdmissionHeld?.()) return { kind: "fallback", reason: "unavailable" };
  if (availability.kind === "exhausted") return { kind: "fallback", reason: "exhausted" };
  if (availability.kind !== "available") return { kind: "fallback", reason: "unavailable" };
  const report = request.predecessor
    ? runtime.readPredecessorReport(request.predecessor.path, request.predecessor.engine)
    : null;
  const artifactDir = statePath("orchestrator", "handoff-digests", request.clientRequestId);
  try {
    const result = await runtime.run({
      autonomousAdmissionHeld: request.autonomousAdmissionHeld,
      key: `orchestrator-handoff:${request.clientRequestId}`,
      /* A fresh empty directory: the summarizer reads only its prompt. */
      cwd: path.join(artifactDir, "cwd"),
      ["prompt"]: digestPrompt(request, report),
      model: CODEX_LUNA_MODEL,
      effort: DIGEST_EFFORT,
      account: availability.account.engine === "codex"
        ? { home: availability.account.home, managed: availability.account.kind === "managed" }
        : null,
      artifactDir,
      timeoutMs: HANDOFF_DIGEST_TIMEOUT_MS,
      sandbox: "read-only",
    });
    if (result.status === "timeout") return { kind: "fallback", reason: "timeout" };
    if (result.status !== "done") return { kind: "fallback", reason: "failed" };
    const redacted = redactForDigest(result.finalOutput).trim();
    if (!redacted) return { kind: "fallback", reason: "empty" };
    if (byteLength(redacted) > HISTORY_BUDGET_BYTES) return { kind: "fallback", reason: "over_budget" };
    const digest = normalizeMarkers(redacted).trim();
    return digest ? { kind: "digest", text: digest } : { kind: "fallback", reason: "empty" };
  } finally {
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
}
