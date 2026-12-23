import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { publicationFailurePhase } from "./publicationHistory";
import { pipelineArtifactsDir } from "./store";
import type { Pipeline, PipelineStageAttempt } from "./types";

/**
 * What a refused publication printed, for the lane record and for the attempt
 * that has to answer it.
 *
 * The record is bounded, and a comparator that lists seventeen failures the
 * base already had fills that bound on its own. The NEW and FLAKY failures are
 * therefore taken out of the complete output first; the record keeps their
 * names and diagnostics and drops the rest. Their full text goes to a file in
 * the lane's artifacts directory, named by the publication operation and
 * carrying its head, so a restart, a repair turn and a fresh attempt all read
 * the refusal they answer. Every caller passes text that is already redacted.
 */

export const PUBLICATION_RECORD_CHARS = 4000;
/** A comparator that prints more than this keeps every name and as much of
    each diagnostic as fits. */
const REFUSAL_FILE_CHARS = 1024 * 1024;
const REFUSAL_FILES_KEPT = 8;
const LINE_CHARS = 160;
const NOTE_CHARS = 260;
/** One long first diagnostic waits for the others' remaining lines past this. */
const FIRST_DIAGNOSTIC_CHARS = 400;

/** The head of `text` within `max`, marked where it was cut, never inside a
    character. */
export function clipPublicationText(text: string, max: number): string {
  if (text.length <= max) return text;
  return max < 1 ? "" : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** A clipped line remains a continuation, even if its first retained bytes
 * spell a hook diagnostic. Complete lines retain their original prefix. */
export function publicationDiagnosticTail(output: string, limit: number): string {
  if (output.length <= limit) return output;
  if (limit < 1) return "";
  const tail = output.slice(-limit);
  if (output[output.length - limit - 1] === "\n" || tail.startsWith("\n")) return tail;
  return `…${tail.slice(1).replace(/^[\uDC00-\uDFFF]/, "")}`;
}

type RefusedTest = {
  /** The comparator's line and every diagnostic line that follows it. */
  text: string;
  /** How much of `text` names the failure, and how much also carries its
      first diagnostic. */
  named: number;
  diagnosed: number;
};

const ENTRY = /^(NEW|FLAKY|PRE-EXISTING|FIXED|REMOVED\/SKIPPED) \S/;
const GATE_LINE = /^(?:pre-push: |PRIVACY GATE:|touched-tests: |gate-runner: |gate-slot: |owned runner: |admitted checks exited )/;
/** Git and the test runner print these, and so does a diagnostic that quotes
    them. They end an entry that is dropped, never one that is handed over. */
const QUOTED_LINE = /^(?:\((?:pass|fail|skip|todo)\) |remote: |fatal: |error: (?:failed to push|RPC failed)|To |Everything up-to-date)/;

function refusedTest(text: string): RefusedTest {
  const head = text.indexOf("\n") === -1 ? text.length : text.indexOf("\n");
  // A runner error carries its first diagnostic on its own line.
  const error = /^(?:NEW|FLAKY) .*?: <[\w-]+ error>/.exec(text.slice(0, head))?.[0].length;
  if (error !== undefined && error < head) return { text, named: error, diagnosed: head };
  const next = text.indexOf("\n", head + 1);
  return { text, named: head, diagnosed: next === -1 ? text.length : next };
}

/** The NEW failures, then the FLAKY ones, each once and whole, and the output
    without any comparator entry. */
export function publicationRefusedTests(output: string): { tests: RefusedTest[]; rest: string } {
  const entries = new Map<string, string[]>();
  const rest: string[] = [];
  let head: string | null = null, body: string[] | null = null;
  const close = () => {
    // Blank lines at the end separate the entry from what follows it.
    while (body?.length && !body.at(-1)!.trim()) body.pop();
    if (head !== null && body) {
      // Two checks can report one failure; its name is listed once.
      const known = entries.get(head) ?? [], text = body.join("\n");
      if (text && !known.includes(text)) known.push(text);
      entries.set(head, known);
    }
    head = body = null;
  };
  for (const line of output.split("\n")) {
    const entry = ENTRY.exec(line);
    if (entry) {
      close();
      body = [];
      if (entry[1] === "NEW" || entry[1] === "FLAKY") head = line;
    } else if (head !== null ? GATE_LINE.test(line) : GATE_LINE.test(line.trimStart()) || QUOTED_LINE.test(line.trimStart())) {
      close();
      rest.push(line);
    } else if (!body) rest.push(line);
    else body.push(line);
  }
  close();
  const texts = [...entries].map(([name, bodies]) => [name, ...bodies].join("\n"));
  return { tests: [...texts.filter(text => text.startsWith("NEW ")), ...texts.filter(text => text.startsWith("FLAKY "))].map(refusedTest),
    rest: rest.join("\n").trim() };
}

/** Share `spare` between entries that want to grow, the smallest needs first. */
function grow(kept: number[], wanted: number[], spare: number): number {
  const order = wanted.map((_, index) => index).sort((a, b) => (wanted[a]! - kept[a]!) - (wanted[b]! - kept[b]!));
  for (const [position, index] of order.entries()) {
    const add = Math.min(Math.max(0, wanted[index]! - kept[index]!), Math.floor(spare / (order.length - position)));
    kept[index]! += add;
    spare -= add;
  }
  return spare;
}

function hookMarkers(lines: string[]): string[] {
  const markers = lines.filter(line => line.startsWith("pre-push: ") || line.startsWith("gate-runner: no verdict:")
    || line.trim() === "PRIVACY GATE: PASS").map(line => line.trim() === "PRIVACY GATE: PASS" ? line.trim() : line);
  // Keep the last occurrence in event order: a later privacy start must
  // remain after an earlier PASS, including when markers repeat.
  return [...new Set(markers.reverse())].reverse().slice(-16);
}

/** The bounded text of an output that holds NEW or FLAKY failures: hook
    phases, every failure's name, first diagnostics, then what else fits. */
function boundRefusedTests(output: string, tests: RefusedTest[], rest: string, limit: number, place: string | null): string {
  const lines = output.split("\n");
  const markers = hookMarkers(lines).map(line => clipPublicationText(line, LINE_CHARS));
  const named = [...new Set(lines.filter(line => line.startsWith("(fail) ")))].slice(0, 8).map(line => clipPublicationText(line, LINE_CHARS));
  // Each entry also spends its line break and the mark of a cut.
  const names = tests.map(test => Math.min(test.named, Math.floor(limit / 2)));
  const cost = (sizes: number[]) => sizes.reduce((sum, size) => sum + size + 2, 0);
  const room = limit - NOTE_CHARS - 4;
  let phases = [...markers, ...named];
  // A passed check says nothing about the refusal; names come before it.
  if (cost(phases.map(line => line.length)) + cost(names) > room) phases = markers.filter(line => !/^pre-push: [^;:]{1,60}: passed in /.test(line));
  let spare = room - cost(phases.map(line => line.length));
  const kept: number[] = [];
  for (const size of names) {
    if (size + 2 > spare) break;
    kept.push(size);
    spare -= size + 2;
  }
  const missing = tests.length - kept.length;
  const shown = tests.slice(0, kept.length);
  if (!missing) {
    // What the other checks printed keeps a part, half of it when privacy
    // refused: its findings are nowhere else in this record.
    const reserve = Math.min(rest.length, Math.floor(spare / (publicationFailurePhase({ outputTail: output }) === "privacy" ? 2 : 4)));
    spare = grow(kept, shown.map((test, index) => Math.min(test.diagnosed, names[index]! + FIRST_DIAGNOSTIC_CHARS)), spare - reserve) + reserve;
    const withRest = Math.min(rest.length, spare);
    spare = grow(kept, shown.map(test => test.text.length), spare - withRest) + withRest;
  }
  const cut = missing > 0 || shown.some((test, index) => kept[index]! < test.text.length);
  const full = place ? `full text: ${place}` : "the full text was not kept";
  const note = missing ? `… ${missing} more NEW or FLAKY failure${missing === 1 ? " is" : "s are"} not named here; ${full}`
    : cut ? `… NEW and FLAKY diagnostics are shortened here; ${full}` : "";
  const head = [...phases, ...shown.map((test, index) => clipPublicationText(test.text, kept[index]! + (kept[index]! < test.text.length ? 1 : 0))),
    ...(note ? [clipPublicationText(note, NOTE_CHARS)] : [])].join("\n");
  const left = limit - head.length - 3;
  return rest && left > 0 ? `${head}\n…\n${publicationDiagnosticTail(rest, left)}` : head;
}

/** The refusal text a lane record keeps. `place` says where the full NEW and
    FLAKY text is. */
export function publicationRecordText(output: string, options: { privacy?: boolean; place?: string | null; limit?: number } = {}): string {
  const limit = options.limit ?? PUBLICATION_RECORD_CHARS;
  if (output.length <= limit) return output;
  const { tests, rest } = publicationRefusedTests(output);
  const bounded = (max: number) => {
    if (tests.length) return boundRefusedTests(output, tests, rest, max, options.place ?? null);
    // Long diagnostics must not erase the hook phases or failing test names.
    // Comparing with the initial tail can lose a PASS when the reserved
    // prefix shortens it, so every retained status is reserved first.
    const lines = output.split("\n");
    const phases = [...hookMarkers(lines), ...[...new Set(lines.filter(line => line.startsWith("(fail) ")))].slice(0, 8)]
      .map(line => clipPublicationText(line, LINE_CHARS)).join("\n");
    return phases ? `${phases}\n…\n${publicationDiagnosticTail(output, max - phases.length - 3)}` : publicationDiagnosticTail(output, max);
  };
  const text = bounded(limit);
  // Check the final bound too: reserving status lines can move a real
  // refusal outside a tail that originally contained it.
  if (!options.privacy || publicationFailurePhase({ outputTail: text }) === "privacy") return text;
  const refusal = "pre-push: privacy: refused\n";
  return refusal + (tests.length ? bounded(limit - refusal.length) : publicationDiagnosticTail(text, limit - refusal.length));
}

const fileName = (operationId: string) => `publication-refusal-${operationId}.md`;
const fileHeader = (operationId: string, sha: string) => `Publication ${operationId} of ${sha} was refused.\n\n`;

/** Keeps one refusal's full NEW and FLAKY text, with whatever else it printed
    that the file has room for, under its operation and head. Answers where it
    is, or null when there is nothing beyond the record or the file could not be
    written. */
export async function keepPublicationRefusal(pipelineId: string, operation: { id: string; sha: string }, output: string): Promise<string | null> {
  const { tests, rest } = publicationRefusedTests(output);
  if (!tests.length || output.length <= PUBLICATION_RECORD_CHARS) return null;
  const failures = tests.map(test => test.text).join("\n");
  const text = failures.length <= REFUSAL_FILE_CHARS ? `${failures}${rest ? `\n\nWhat else the publication printed:\n${publicationDiagnosticTail(rest, REFUSAL_FILE_CHARS - failures.length)}` : ""}`
    : boundRefusedTests(output, tests, rest, REFUSAL_FILE_CHARS, null);
  const directory = pipelineArtifactsDir(pipelineId);
  const file = path.join(directory, fileName(operation.id));
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(temporary, fileHeader(operation.id, operation.sha) + text, { encoding: "utf8", mode: 0o600 });
    await fs.promises.rename(temporary, file);
  } catch {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
    return null;
  }
  await dropOldRefusals(directory, file).catch(() => {});
  return `pipelines/${pipelineId}/${fileName(operation.id)} in the Delegatus state directory`;
}

async function dropOldRefusals(directory: string, current: string): Promise<void> {
  const files = (await fs.promises.readdir(directory)).filter(name => /^publication-refusal-.+\.md$/.test(name))
    .map(name => path.join(directory, name)).filter(file => file !== current);
  const dated = await Promise.all(files.map(async file => ({ file, at: (await fs.promises.stat(file)).mtimeMs })));
  dated.sort((a, b) => b.at - a.at);
  for (const { file } of dated.slice(REFUSAL_FILES_KEPT - 1)) await fs.promises.rm(file, { force: true });
}

async function keptRefusal(pipelineId: string, operationId: string, sha: string): Promise<string | null> {
  const text = await fs.promises.readFile(path.join(pipelineArtifactsDir(pipelineId), fileName(operationId)), "utf8").catch(() => null);
  const header = fileHeader(operationId, sha);
  return text?.startsWith(header) ? text.slice(header.length) : null;
}

/** The refusal the next attempt answers: the newest one this lane recorded,
    with the full text kept for its operation. `detail` is what the caller
    holds, used when no later refusal replaced it. `refused` is false when the
    lane holds no refusal and `detail` is only what the caller passed. */
export async function publicationRefusalHandoff(pipeline: Pipeline, attempt: Pick<PipelineStageAttempt, "publicationRepair">, detail: string): Promise<{ detail: string; full: string | null; refused: boolean }> {
  const operation = pipeline.delivery?.operation;
  const repair = attempt.publicationRepair;
  if (operation?.state === "settled" && operation.result?.ok === false && operation.result.outcome !== "superseded" && operation.result.failure) {
    return { detail: operation.result.error, full: await keptRefusal(pipeline.id, operation.id, operation.sha), refused: true };
  }
  if (!repair) return { detail, full: null, refused: false };
  // A granted push can be refused and its operation replaced while the older
  // repair record stays. The per-head history still names that refusal.
  const later = Object.values(pipeline.publicationRecovery ?? {})
    .flatMap(head => head.history.map(entry => ({ ...entry, sha: head.sha })))
    .filter(entry => entry.cause === "check-failure" && entry.operationId !== repair.operationId && entry.at > repair.refusedAt)
    .sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  if (!later) return { detail, full: await keptRefusal(pipeline.id, repair.operationId, repair.sha), refused: true };
  const refused = "publication refused: ";
  const journal = pipeline.delivery?.journal.findLast(entry => entry.kind === "recovery" && entry.reason.startsWith(refused) && entry.at <= later.at);
  return { detail: journal && journal.at > repair.refusedAt ? journal.reason.slice(refused.length) : later.detail,
    full: await keptRefusal(pipeline.id, later.operationId, later.sha), refused: true };
}

export function publicationRefusalText(refusal: { detail: string; full: string | null }): string {
  return refusal.full === null ? refusal.detail
    : `${refusal.detail}\n\nEvery NEW and FLAKY failure of this refusal, in full:\n${refusal.full}`;
}

const REPAIR_HEADING = String.raw`(?:Publication repair round \d+ of \d+\. The previous attempt passed; its committed work is preserved at the accepted head\.|The previous attempt passed and its committed work is preserved at the accepted head\. Its producer could not complete publication repair\.)\n\nRepair the following publication refusal using this stage's current instructions, [^\n]*:\n\n`;
/** The key is the digest of the text between the marks, so nothing a refusal
    prints can close its own block. */
const REFUSAL_BLOCK = String.raw`\[Publication refusal ([0-9a-f]{12})\]\n[\s\S]*?\n\[End of publication refusal \1\]`;
const REPAIR_SECTION = new RegExp(`(?:^|\\n\\n)${REPAIR_HEADING}${REFUSAL_BLOCK}`, "g");
/** Inputs stored before the marks existed: a request ends where the next one
    or a note appended by prompts.ts begins. */
const UNMARKED_SECTION = new RegExp(`(?:^|\\n\\n)${REPAIR_HEADING}[\\s\\S]*?(?=\\n\\n(?:${REPAIR_HEADING}|Decision continuation for stage |Attempt \\d+ was cut by |The previous attempt of this stage \\(attempt \\d+\\) was )|$)`, "g");
const REPLACED_REFUSAL = "[An earlier publication refusal stood here. The newest one follows.]";

export function publicationRefusalBlock(text: string): string {
  const key = crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
  return `[Publication refusal ${key}]\n${text}\n[End of publication refusal ${key}]`;
}

/** An attempt's input without the refusals it already answered. What was
    appended after one stays: an operator's answer, a cut or a memory note. */
export function withoutPublicationRefusals(input: string | null | undefined): string {
  // Whole blocks go first: a refusal can quote a request heading, and reading
  // that heading as an unmarked request would run past the end of its block.
  return (input ?? "").replace(REPAIR_SECTION, "").replace(new RegExp(REFUSAL_BLOCK, "g"), REPLACED_REFUSAL)
    .replace(UNMARKED_SECTION, "").replace(/^\n+/, "");
}

/** A producer's input with this repair request at its end, holding the newest
    refusal and none of the older ones. */
export function publicationRepairInput(input: string | null | undefined, request: string[], refusal: string): string {
  return [withoutPublicationRefusals(input), ...request, publicationRefusalBlock(refusal)].filter(Boolean).join("\n\n");
}

/** The question an answered publication park carries into the next attempt:
    why the lane parked, and the newest refusal in full. */
export function publicationDecisionQuestion(stateDetail: string, refusal: { detail: string; full: string | null }): string {
  return publicationRefusalBlock([stateDetail, publicationRefusalText({ ...refusal, detail: stateDetail.includes(refusal.detail) ? "" : refusal.detail }).trim()]
    .filter(Boolean).join("\n\n"));
}
