/*
 * Which part of an operator's delivered message they typed
 * (docs/design/operator-decisions-table.md §3.6). The composer and the server
 * put text of their own, much of it written by agents, into the same delivery:
 * pending bridge reports, task chips, the view line, the redirect note, a
 * task's text, the lines around a message from Telegram. The operator marks
 * what they paste as a quote or a code block. Neither is the operator's word. operatorDecisionTool.test.ts builds its
 * messages with the producers' real functions, so a changed shape fails there.
 */
import { BRIDGE_TRAILER, RELAY_TASK_HEADER, TELEGRAM_REPLY_HEADER, TELEGRAM_REPLY_WITHOUT_TEXT } from "@/lib/bridge/directive";

export interface MessagePart { kind: "typed" | "marked" | "composed"; text: string }

/** `taskDeliveryText`: the send button of a task. Its short id has eight characters. */
const TASK_SEND = /^Task #[\w-]{8}: /u;
const BRIDGE_OPENS = new Set(["While you were away the manager reported:",
  "Other sessions also reported (NOT the manager — attribute these to their own agent):"]);
const BRIDGE_CLOSES = "Mention what matters in your own words. Do not read this list aloud.";
const COMPOSED_LINES = new Set([TELEGRAM_REPLY_HEADER, TELEGRAM_REPLY_WITHOUT_TEXT]);
const COMPOSED_LINE = [
  BRIDGE_TRAILER,
  /^\[Delegatus\] Redirected to you, the current orchestrator: /u,
  /^\[viewer context — the operator is looking at: .*\]$/u,
  /^\[task reference — id [\w-]{1,64}, title ".*"; read it with get_task\]$/u,
];
const composedLine = (line: string) => COMPOSED_LINES.has(line) || line.startsWith(RELAY_TASK_HEADER) || COMPOSED_LINE.some(shape => shape.test(line));
const FENCE = /^\s*(`{3,}|~{3,})/u;
const CODE_SPAN = /(`{3,}.*?`{3,})/u;

/** The message as runs of adjacent lines of one kind, in its own characters. */
export function messageParts(message: string): MessagePart[] {
  const parts: MessagePart[] = [];
  const add = (kind: MessagePart["kind"], line: string) => {
    const last = parts.at(-1);
    if (last?.kind === kind) last.text += `\n${line}`; else parts.push({ kind, text: line });
  };
  const lines = message.normalize("NFC").split("\n");
  const trimmed = lines.map(line => line.trimEnd());
  // A report's body may hold any text, the closing line included: the last one ends the list.
  const opens = trimmed.findIndex(line => BRIDGE_OPENS.has(line));
  const closes = opens < 0 ? -1 : trimmed.lastIndexOf(BRIDGE_CLOSES);
  const reported = (index: number) => opens >= 0 && index >= opens && (closes < opens || index <= closes);
  let fence: string | null = null, taskSend: boolean | null = null;
  for (const [index, raw] of lines.entries()) {
    const line = trimmed[index]!;
    if (taskSend || reported(index) || (fence === null && composedLine(line))) { add("composed", raw); continue; }
    taskSend ??= TASK_SEND.test(raw);
    if (taskSend) { add("composed", raw); continue; }
    const mark = FENCE.exec(line)?.[1];
    if (fence !== null) {
      add("marked", raw);
      if (mark?.startsWith(fence) && line.trim() === mark) fence = null;
      continue;
    }
    // Backticks closed on their own line are a code span; the words after it are typed.
    if (mark && !line.trimStart().slice(mark.length).includes(mark)) { fence = mark; add("marked", raw); continue; }
    if (/^\s*>/u.test(line)) { add("marked", raw); continue; }
    raw.split(CODE_SPAN).forEach((piece, at, pieces) => { if (piece || pieces.length === 1) add(at % 2 ? "marked" : "typed", piece); });
  }
  return parts;
}

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
/** From this many words on, words an agent wrote earlier are a copy. Shorter
    answers name an option the agent offered, as a decision often does. */
const COPIED_WORDS = 5;

/** Any excerpt the copy check could reject includes at least one of
    these word sequences. Use the same normalization at retention time. */
export function* copyWindows(text: string) {
  const tokens = words(text.normalize("NFC"));
  for (let i = COPIED_WORDS; i <= tokens.length; i++) yield tokens.slice(i - COPIED_WORDS, i).join(" ");
}

/** The quote, and the sentence around it within its line and across line wraps, where long enough to be a copy. */
export function copyCandidates(text: string, at: number, quote: string): string[] {
  const sentence = (lineEnd: string) => {
    const boundary = new RegExp(`(?<=[.!?…])\\s+|${lineEnd}`, "u");
    const tail = /[.!?…]$/u.test(quote) ? "" : text.slice(at + quote.length).split(boundary)[0]!;
    return text.slice(0, at).split(boundary).at(-1)! + quote + tail;
  };
  return [quote, sentence("\\n"), sentence("\\n\\s*\\n")].map(words).filter(found => found.length >= COPIED_WORDS).map(found => found.join(" "));
}

/** Whether an agent's text holds one of the candidates, whatever its case, marks and spacing. */
export function holdsCopy(agentText: string, candidates: readonly string[]): boolean {
  const held = ` ${words(agentText.normalize("NFC")).join(" ")} `;
  return candidates.some(candidate => held.includes(` ${candidate} `));
}
