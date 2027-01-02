import type { Payload } from "./contract";
import { gateSentences, retractsRequest, type OperatorInput } from "./gate";

/** Withdrawal applies only to a confirmation already waiting. */
const REFUSED = /\b(?:don['’]?t|do not|never)\s+(?:send|delegate|ask|tell)\b|(?:не\s+(?:надсилай|відправляй|делегуй|прос[иі]|передавай))/iu;
const words = (rows: readonly OperatorInput[]) => rows.map(row => row.text).join(" ");
/** Instruction text as one request reads, whatever its spacing or closing stop. Case is kept everywhere,
 * the opening word too: "Release: what changed?" and "release: what changed?" name two targets, so two
 * requests. A capitalization variant or a rephrasing is named by its request handle, never by folding words. */
export const requestText = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim().replace(/[.!?…]+$/u, "");
/** One composed task, counted in Unicode scalars. Overflow is refused for recomposition. */
export const VOICE_ASK_MAX_CHARS = 4_000;
/** Room for an overlong task to reach the handler and receive a useful refusal. */
export const VOICE_ASK_ENVELOPE_CHARS = 6_000;
/** A compact reference keeps long tasks from crowding their handles out of backend context. */
export function askGist(instruction: string): string {
  const scalars = [...instruction];
  return scalars.length > 400 ? scalars.slice(0, 400).join("") + "…" : instruction;
}
/** A request the session already holds, whatever became of it: the turn it was raised in and its words. */
export interface EarlierRequest { turn?: number; instruction: string }

/**
 * Live's backend judges the request's meaning; admission enforces structure. The same words as a request the
 * session already holds, raised in an earlier turn, are a repeat of it (the same operator turn is one request, see
 * `sameRequest`). Whether the operator asked again is the backend model's judgment, passed as `renewed`: such a
 * request is new, also after the first was cancelled. Nothing here reads the operator's words for it.
 */
export function liveProposalRefusal(instruction: string, inputs: readonly OperatorInput[], sourceTurn?: number, earlier: readonly EarlierRequest[] = [], renewed = false): "invalid_instruction" | "already_requested" | null {
  if (!instruction.trim() || [...instruction.trim()].length > VOICE_ASK_MAX_CHARS) return "invalid_instruction";
  const turn = sourceTurn ?? inputs.at(-1)?.turn;
  const repeated = turn !== undefined && earlier.some(row => row.turn !== undefined && row.turn < turn && requestText(row.instruction) === requestText(instruction));
  return repeated && !renewed ? "already_requested" : null;
}
/** Whether the operator's own words decline or take back what waits for them: "No.", "Cancel it.", "Don't send it.", «Ні, не треба». */
export const spokenDecline = (text: string): boolean => REFUSED.test(text) || retractsRequest(text);
export function waitingConfirmationWithdrawn(inputs: readonly OperatorInput[], sourceTurn?: number): boolean {
  const later = sourceTurn === undefined ? inputs.slice(-1) : inputs.filter(row => (row.turn ?? -1) > sourceTurn);
  return spokenDecline(words(later).slice(-2_000));
}

const QUOTES = /["“”„«»]/u;
const CALL = String.raw`(?:call|conversation|chat|session|talk)`;
const UK_CALL = String.raw`(?:розмов|дзвін|дзвон|бесід|сесі|сеанс|разговор|звон|бесед|сесси)\p{L}*`;
const UK_START = String.raw`(?:^|[\s,])`;
const UK_CLOSE = String.raw`(?=[\s,.:;!?…]|$)`;
/* Ending the whole voice conversation, in the three languages the operator
   speaks to it: a verb with the call as its object, hanging up, a closing
   verb standing alone ("заверши", "закончим"), or a goodbye. A verb with any
   other object ("finish the task", "заверши завдання") ends a piece of work. */
const END = new RegExp([
  String.raw`\b(?:end|finish|stop|close|terminate|wrap up|leave|quit)\s+(?:(?:the|this|our)\s+)?(?:(?:entire|whole|voice)\s+)*${CALL}\b`,
  String.raw`\bhang\s+up\b`,
  String.raw`\b(?:good\s?bye|bye)\b`,
  String.raw`\b(?:let's|let us|we can|you can)\s+(?:end|finish|stop|wrap up)(?:\s+(?:here|now|there|for now|for today))?(?=[.!?,]|$)`,
  String.raw`\b(?:that's|that is|that will be)\s+all(?:\s+for\s+(?:now|today))?(?=[.!?,]|$)`,
  String.raw`\b(?:i'm|i am|we're|we are)\s+done(?:\s+(?:here|for now|for today))?(?=[.!?,]|$)`,
  String.raw`${UK_START}(?:заверш|закінч|припин|законч|заканчива|прекрат)\p{L}*\s+(?:(?:цю|цей|нашу|наш|эту|этот|всю|весь)\s+)?(?:голосов\p{L}+\s+)?${UK_CALL}${UK_CLOSE}`,
  String.raw`${UK_START}(?:заверши|завершуй|завершити|завершимо|завершуємо|закінчуй|закінчимо|закінчуємо|завершить|завершай|завершаем|закончим|заканчиваем|закругляемся|закругляймося)(?=[.!?…]|$)`,
  String.raw`${UK_START}(?:клади|поклади|положи|вішай|вешай)\s+(?:трубк|слухавк)\p{L}+${UK_CLOSE}`,
  String.raw`${UK_START}(?:бувай|до\s+побачення|до\s+свидания|на\s+все\s+добре)${UK_CLOSE}`,
].join("|"), "u");
const END_CONDITION = /\b(?:if|unless|maybe|perhaps|in case|whether|when|once|after|until|before|only|as soon as)\b|(?:^|[\s,])(?:якщо|якби|можливо|мабуть|чи|коли|щойно|після|доки|поки|лише|тільки|если|когда|после|пока|только|возможно)(?=[\s,]|$)/u;
const END_NEGATION = /\b(?:not|never|don't|dont|do not)\b|n't\b|(?:^|[\s,])(?:не|ніколи|никогда)(?=[\s,]|$)/u;
const END_POLITE = /^(?:(?:can|could|shall|should|may|will|would)\s+(?:we|you|i)\b|(?:можеш|можете|можемо|можна|можешь|можем|можно|давай)(?=[\s,]))/u;

/** Whether one utterance, read whole, asks to end the entire voice conversation. */
export function explicitEndRequest(utterance: string): { admit: true } | { admit: false; reason: string } {
  if (QUOTES.test(utterance)) return { admit: false, reason: "quoted" };
  const all = gateSentences(utterance);
  const last = all.findLastIndex(sentence => END.test(sentence));
  if (last === -1) return { admit: false, reason: "not_requested" };
  for (const [at, sentence] of all.entries()) {
    if (!END.test(sentence)) {
      // Taken back after it was said ("End the call. Actually, wait."), or the talk went on to a question.
      if (at > last && retractsRequest(sentence)) return { admit: false, reason: "retracted" };
      if (at > last && sentence.includes("?")) return { admit: false, reason: "question" };
      continue;
    }
    if (END_CONDITION.test(sentence)) return { admit: false, reason: "conditional" };
    if (END_NEGATION.test(sentence)) return { admit: false, reason: "negated" };
    if (sentence.includes("?") && !END_POLITE.test(sentence)) return { admit: false, reason: "question" };
  }
  return { admit: true };
}

/**
 * Whether the model's `end_conversation` call may close the session. The
 * operator's turn when Live delegated is read as it stands, finished or still
 * arriving: it must ask to end the whole conversation. A question, a quote, a
 * condition, a negation or finishing a piece of work refuses, and so does
 * later speech that takes the request back. With no operator speech on record
 * the model's reading stands, as it does for a proposal.
 */
export function liveEndRefusal(inputs: readonly OperatorInput[], sourceTurn?: number): string | null {
  const turn = sourceTurn ?? inputs.at(-1)?.turn;
  const source = turn === undefined ? inputs.slice(-1) : inputs.filter(row => row.turn === turn);
  if (!source.length) return null;
  if (turn !== undefined && retractsRequest(words(inputs.filter(row => (row.turn ?? -1) > turn)).slice(-2_000))) return "retracted";
  const verdict = explicitEndRequest(words(source));
  if (verdict.admit) return null;
  // A backchannel can split the request from the words that follow it.
  if (turn !== undefined && verdict.reason === "not_requested") for (let back = 1; back <= 2; back += 1)
    if (explicitEndRequest(words(inputs.filter(row => row.turn !== undefined && row.turn >= turn - back && row.turn <= turn))).admit) return null;
  return verdict.reason;
}

const MODE_NAME = /(?:\bhands[-‑ ]?free\b|(?<!\p{L})без рук(?!\p{L}))/u;
const MODE_POLITE = /^(?:(?:can|could|will|would) you|можеш|можете|могли б ви) /u;
const ATTRIBUTION = /^(?:(?:that|this|it)(?:'s| is| was) (?:what .+ (?:says|said|reads)|how .+ (?:reads|written)|the (?:phrase|label|name|text))|(?:the )?(?:button|label|sign) (?:says|reads)|(?:так|це) (?:написано|сказано|називається|фраза|назва|те,? що))(?!\p{L})/u;

/* A mode change also needs the looser conditions people speak in a clause of its own ("Assuming I'm driving, …"). */
const MODE_CONDITION = new RegExp([END_CONDITION.source,
  String.raw`\b(?:assuming|provided|providing|suppose|supposing|as long as)\b|\bwhile (?:i|we)\b|^should (?:i|we)\b`,
  String.raw`(?:^|[\s,])(?:раптом|припустимо|допустимо|[ув] разі|за умови|вдруг|в случае)(?=[\s,]|$)`,
  String.raw`(?:^|[\s,])як(?: я| ми)? (?:буду|будемо|сяду|сядемо|поїду|поїдемо|скажу|попрошу)(?=[\s,]|$)`].join("|"), "u");
const REPORTS = String.raw`(?:say|says|said|told me|goes|call it|calls it|called it|write|writes|wrote|каже|кажуть|сказав|сказала|сказали|говорить|говорять|пише|пишуть|написав|написала|написали|говорит|говорят|сказал|пишет)`;
/* A clause that only names who said the words beside it, or marks them as an example. */
const REPORTED = new RegExp(String.raw`^(?:(?:(?:as|як|как) )?(?:\p{L}+ ){0,2}${REPORTS}(?: (?:he|she|they|він|вона|вони|он|она|они))?|(?:in )?quotes?|unquote|(?:for )?example|цитую|цитата|наприклад|скажімо)$`, "u");
/* A question about what someone said is the operator's own ("Без рук, що він сказав?"). */
const reported = (clause: string) => !clause.includes("?") && REPORTED.test(clause.replace(/[.,:;!…]+$/u, ""));

/** A missing object or label still belongs to the operator, however long
 * the voice acknowledged it. A completed mention has its object already. */
function openIntroduction(sentence: string, answered = false): boolean {
  if (MODE_NAME.test(sentence)) return false;
  if (sentence.endsWith(":")) return true;
  const stem = sentence.replace(/[.,:;!?…]+$/u, "");
  if (/(?:^|\s)(?:say|says|said|saying|repeat|quote|phrase|called|reads|скажу|сказав|сказала|каже|кажу|повтори|фраза|називається|написано|не|don't|do not|['‘])$/u.test(stem)) return true;
  if (reported(sentence)) return true;
  if (/(?:^|\s)(?:(?:phrase|label|button|name|word|text|title) is|(?:the|these) words|(?:фраза|назва|команда) така)$/u.test(stem)) return true;
  return !answered && !/[.!?]$/u.test(sentence) && (QUOTES.test(stem) || MODE_CONDITION.test(stem) || END_NEGATION.test(stem));
}

/** A full answer can close an otherwise ambiguous condition ("If I'm driving").
 * A delegation alone has no reply. Count only the last snapshot per segment. */
function answeredBefore(events: readonly Payload[], itemId: string): boolean {
  const start = events.findIndex(event => event.type === "transcript.snapshot" && event.itemId === itemId);
  const seen = new Set<string>();
  let count = 0;
  for (let i = start - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type !== "transcript.snapshot") continue;
    if (event.speaker === "operator") break;
    if (seen.has(event.itemId)) continue;
    seen.add(event.itemId);
    if (/\b(?:go (?:on|ahead)|listening)\b|(?:^|\s)(?:говоріть далі|продовжуйте|слухаю)(?!\p{L})/iu.test(event.text)) continue;
    count += event.text.trim().split(/\s+/u).length;
    if (count > 4) return true;
  }
  return false;
}

/** A follow-up can attribute, withdraw or limit the command. Negation or
 * timing inside a separate explanation or request belongs to that sentence. */
function qualifiesCommand(text: string): boolean {
  return ATTRIBUTION.test(text) || reported(text) || retractsRequest(text)
    || /^(?:but |але )?(?:only|if|unless|when|once|after|until|before|not|don't|dont|do not|never|тільки|лише|якщо|коли|після|доки|поки|не|ніколи)(?!\p{L})/u.test(text);
}

function modeCommand(sentence: string): boolean | null {
  const text = sentence.replace(/[.!?]+$/u, "").replace(/[\s,]+/gu, " ")
    .replace(/^(?:hey|ok|okay|добре|окей|гаразд) /u, "").replace(/^(?:delegatus|делегатусе) /u, "")
    .replace(/(?:^| )(?:please|будь ласка)(?= |$)/gu, "").trim()
    .replace(/hands[-‑ ]?free/gu, "hands-free");
  const polite = MODE_POLITE.test(text);
  if (sentence.includes("?") && !polite) return null;
  const command = text.replace(MODE_POLITE, "").replace(/^(?:now|зараз) | (?:now|зараз)$/gu, "");
  if (/^(?:hands-free(?: mode)?|(?:режим )?без рук)$/u.test(command)) return polite ? null : true;
  if (/^(?:(?:turn on|enable|start|(?:let's )?go|switch to) (?:the )?hands-free(?: mode)?|(?:turn )?hands-free(?: mode)? on)$/u.test(command)) return true;
  if (/^(?:(?:turn off|disable|stop|exit|leave|end) (?:the )?hands-free(?: mode)?|(?:turn )?hands-free(?: mode)? off)$/u.test(command)) return false;
  if (/^(?:[ув]вімкн(?:и|іть)|включ(?:и|іть)|активуй(?:те)?|давай|перейд(?:и|іть) [ув]) (?:режим )?без рук$/u.test(command)) return true;
  if (/^(?:(?:досить|вимкн(?:и|іть)|виключ(?:и|іть)|выключи) (?:режиму? )?|вийд(?:и|іть) з режиму )без рук$/u.test(command)) return false;
  if (polite && /^(?:увімкнути|ввімкнути|включити) (?:режим )?без рук$/u.test(command)) return true;
  if (polite && /^(?:вимкнути|виключити) (?:режим )?без рук$/u.test(command)) return false;
  return null;
}

/** Keep commas inside a polite command ("вимкни, будь ласка, режим без рук")
 * before looking for a standalone command among other clauses. */
function modeInSentence(sentence: string): boolean | null {
  if (MODE_CONDITION.test(sentence) || END_NEGATION.test(sentence)) return null;
  const whole = modeCommand(sentence);
  if (whole !== null) return whole;
  const clauses = sentence.replace(/, ?(?:please|будь ласка), ?/gu, " ").split(/[,;]\s*/u);
  const index = clauses.findIndex(clause => MODE_NAME.test(clause));
  if (index < 0 || clauses.length === 1) return null;
  const before = clauses.slice(0, index);
  const after = clauses.slice(index + 1);
  if (before.some(clause => openIntroduction(clause) || retractsRequest(clause)) || after.some(qualifiesCommand)) return null;
  if (clauses.some((clause, i) => i !== index && MODE_NAME.test(clause))) return null;
  if (sentence.includes("?") && !/^(?:what|how|who|where|що|як|хто|де)(?!\p{L})/u.test(after[0] ?? "")) return null;
  // Keep the direction if the transcript also split "turn off, hands-free".
  const mode = clauses[index];
  return modeCommand([before.at(-1), mode].join(" ")) ?? modeCommand([mode, after[0]].join(" ")) ?? modeCommand(mode);
}

/** Only the latest delegated turn can grant a mode change. */
export function handsFreeRequest(inputs: readonly OperatorInput[], turn?: number, events: readonly Payload[] = []): boolean | null {
  const last = inputs.at(-1);
  if (!last || turn !== last.turn) return null;
  const source = turn === undefined ? [last] : inputs.filter(row => row.turn === turn);
  const utterance = words(source);
  if (QUOTES.test(utterance)) return null;
  if (turn !== undefined) {
    const previous = gateSentences(words(inputs.filter(row => row.turn === turn - 1)));
    const tail = previous.at(-1) ?? "";
    const attributed = ATTRIBUTION.test(tail) && MODE_NAME.test(previous.at(-2) ?? "");
    if (!attributed && openIntroduction(tail, answeredBefore(events, source[0].itemId))) return null;
  }
  let request: boolean | null = null;
  const sentences = gateSentences(utterance);
  for (const [i, sentence] of sentences.entries()) {
    if (!MODE_NAME.test(sentence)) {
      if (request !== null && qualifiesCommand(sentence)) return null;
      continue;
    }
    if (openIntroduction(sentences[i - 1] ?? "")) return null;
    const command = modeInSentence(sentence);
    if (command === null || (request !== null && request !== command)) return null;
    request = command;
  }
  return request;
}
