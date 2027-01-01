import type { TurnState } from "@/lib/accounts/migration/contracts";
import { activityFactsFromRecords } from "@/lib/lifecycle/agentActivityEvidence";
import type { FileEntry, TranscriptEngine } from "../types";
import { activityVerdict, tailRecordsResult, transcriptTurnResult, transcriptVerdict } from "./activity";
import { ctxFor } from "./context";
import { entryEffortResult, processEffort } from "./effort";
import { readHead } from "./head";
import { entryModelsResult } from "./model";
import { goalFor, planFor } from "./plan";
import { hostedQuestion, questionReadingFor, type PendingQuestionDraft } from "./questions";
import { lastAgentWorkAtFor, lastAssistantMessageAtFor, lastTurnFor } from "./turnDuration";
import { withTranscriptWindow } from "./transcriptWindow";
import { pendingWakeupFor } from "./wakeup";

/** What one transcript says about itself, read from its cached tail window.
    The board scan, the catalog's stored description and the single-conversation
    entry all take their turn, model and context readings here, so they cannot
    disagree about the same bytes. */
export function hydrateTranscriptFacts(entry: FileEntry, options: { tailOnly?: boolean } = {}): void {
  const verdict = activityVerdict(entry.root, entry.path, entry.mtime, entry.size);
  entry.activity = verdict.state;
  entry.activityReason = verdict.reason;
  entry.derivationComplete = verdict.complete;
  if (entry.engine === "opencode") return;
  if (entry.path.endsWith(".jsonl") && entry.engine !== "shell") {
    const authoritative = transcriptTurnResult(entry.path, entry.size, entry.mtime * 1000, entry.engine);
    entry.derivationComplete &&= authoritative.complete;
    if (authoritative.complete) {
      entry.authoritativeTurn = authoritative.turn;
      entry.recoveryReleased = authoritative.recoveryReleased;
    }
  }
  const models = entryModelsResult(entry, options.tailOnly);
  entry.model = models.value.display;
  entry.launchModel = models.value.launch;
  entry.derivationComplete &&= models.complete;
  const effort = entryEffortResult(entry, options.tailOnly);
  entry.effort = effort.value;
  entry.derivationComplete &&= effort.complete;
  entry.plan = planFor(entry);
  entry.goal = goalFor(entry);
  entry.ctx = ctxFor(entry);
  entry.lastTurn = lastTurnFor(entry);
  if (entry.engine === "claude" || entry.engine === "codex") {
    const tail = tailRecordsResult(entry.path, entry.size, entry.mtime * 1000);
    if (tail.complete) {
      const facts = activityFactsFromRecords(tail.records);
      facts.turnBoundaryVerified = !tail.prefixTruncated || facts.turnBoundaryFound === true;
      entry.agentActivity = facts;
    } else entry.agentActivity = { lastRecordAt: null, turnBoundaryVerified: false };
  }
  entry.lastAssistantMessageAt = lastAssistantMessageAtFor(entry);
  entry.lastAgentWorkAt = lastAgentWorkAtFor(entry);
  entry.pendingWakeup = pendingWakeupFor(entry);
}

const FACT_FIELDS = [
  "derivationComplete", "authoritativeTurn", "recoveryReleased", "model", "launchModel", "effort", "plan", "goal", "ctx", "lastTurn",
  "agentActivity", "lastAssistantMessageAt", "lastAgentWorkAt", "pendingWakeup",
] as const satisfies readonly (keyof FileEntry)[];

/** Everything a transcript's bytes say, with nothing that depends on the
    clock, a process, a grant or a dismissal: those are applied on every read. */
export interface TranscriptFacts {
  entry: Pick<Partial<FileEntry>, typeof FACT_FIELDS[number]>;
  /** The turn the activity verdict is read from, or null without one. */
  turn: TurnState["state"] | null;
  question: PendingQuestionDraft | null;
  /** Whether the reading settles that a question is or is not open. */
  questionProven: boolean;
}

/** `tailOnly` leaves out what only a head beyond the tail could suggest. */
export function readTranscriptFacts(file: FileEntry, options: { tailOnly?: boolean } = {}): TranscriptFacts {
  const entry: FileEntry = { ...file, pid: null, proc: null };
  hydrateTranscriptFacts(entry, options);
  const question = questionReadingFor(entry);
  const activity = transcriptTurnResult(entry.path, entry.size, entry.mtime * 1000, entry.engine as TranscriptEngine, false);
  const facts: Record<string, unknown> = {};
  for (const field of FACT_FIELDS) if (entry[field] !== undefined) facts[field] = entry[field];
  return { entry: facts as TranscriptFacts["entry"], turn: activity.turn.state, question: question.draft, questionProven: question.proven };
}

/** The facts on an entry, at this clock and for the process it names now. */
export function applyTranscriptFacts(file: FileEntry, facts: TranscriptFacts): void {
  Object.assign(file, facts.entry);
  const verdict = transcriptVerdict(facts.turn, file.mtime, facts.entry.derivationComplete !== false);
  file.activity = verdict.state;
  file.activityReason = verdict.reason;
  const launched = processEffort(file);
  file.effort = (file.root === "claude-projects" ? launched ?? file.effort : file.effort ?? launched) ?? null;
  if (file.pendingWakeup && file.pendingWakeup.fireAt <= Date.now()) file.pendingWakeup = null;
  file.pendingQuestion = hostedQuestion(file, facts.question);
}

/** A stored description stays small whatever an agent wrote into its plan. */
const STORED_FACTS_CHARS = 16 * 1024;

/** The facts as the catalog row keeps them: one string, so an unchanged file
    compares equal and writes nothing. The board's own tail is the reference
    here, so a question it does not show counts as settled. The readings stay
    out of the scan's caches: the board keeps a card for a turn it already knows
    is open, and a catalog pass must not make it know every one. */
export function storeTranscriptFacts(file: FileEntry): string {
  const mtimeMs = file.mtime * 1000;
  const tail = tailRecordsResult(file.path, file.size, mtimeMs);
  /* The prefix the description was just read from, so a growing transcript
     costs its pass no second look at the start. */
  const head = readHead(file.path, file.size, mtimeMs).value?.bytes ?? Buffer.alloc(0);
  const facts = withTranscriptWindow({ path: file.path, head, tail, sidecar: null }, () => readTranscriptFacts(file));
  facts.questionProven = facts.entry.derivationComplete !== false;
  let text = JSON.stringify(facts);
  if (text.length > STORED_FACTS_CHARS) {
    delete facts.entry.plan;
    delete facts.entry.goal;
    text = JSON.stringify(facts);
  }
  if (text.length > STORED_FACTS_CHARS) text = JSON.stringify({ ...facts, question: null, questionProven: false });
  return text.length > STORED_FACTS_CHARS ? "" : text;
}

export function storedTranscriptFacts(text: string | undefined): TranscriptFacts | null {
  if (!text) return null;
  try {
    const facts = JSON.parse(text) as Partial<TranscriptFacts> | null;
    return facts && typeof facts.entry === "object" && facts.entry && typeof facts.questionProven === "boolean" ? facts as TranscriptFacts : null;
  } catch { return null; }
}
