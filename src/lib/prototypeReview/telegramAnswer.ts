import { loadTasksForList } from "@/lib/tasks/store";
import { runsElsewhere } from "@/lib/links/linked";
import { normalizePrototypeAnswers, recommendedAnswers } from "./questions";
import { FULL_TELEGRAM_PROTOTYPE_REFERENCE as fullReference, LEGACY_TELEGRAM_PROTOTYPE_REFERENCE as legacyReference,
  unescapeTelegramPrototypeReply } from "./reference";
import { loadSeatRounds } from "./seatRounds";
import { prototypeTextLength } from "./textLength";
import type { BoardTask } from "@/lib/tasks/types";
import type { DecidePrototypeInput, PrototypeAnswer, PrototypeReviewRound } from "./types";

export function prototypeReference(round: Pick<PrototypeReviewRound, "id">): string {
  return `#proto-${round.id}`;
}

/** Human-readable titles never supply identity or grammar. */
export function prototypeCopyLine(round: PrototypeReviewRound, variant?: number): string {
  const answers = round.questions?.length
    ? variant === undefined ? " · Відповіді рекомендовані"
      : ` · Відповіді ${recommendedAnswers(round.questions).map((a, i) => `${i + 1}${String.fromCharCode(97 + a.options[0]!)}`).join(" ")}`
    : "";
  const tail = `» ${prototypeReference(round)}${variant === undefined ? "" : ` · Варіант ${variant}`}${answers}`;
  const title = round.title.normalize("NFC").replace(/[\r\n·«»<>*_`&#]/g, " ").replace(/\s+/g, " ").trim();
  const budget = 256 - "Прототип «".length - tail.length;
  const cut = title.length > budget ? `${title.slice(0, budget - 1)}…` : title;
  return `Прототип «${cut}${tail}`;
}

export function normalizeTelegramAnswer(text: string): string {
  return unescapeTelegramPrototypeReply(text)
    .split(/\r?\n/).map(line => line.replace(/[^\S\n]+/g, " ").trim()).join("\n");
}
export type PrototypeAnswerMatch = { round: PrototypeReviewRound; input: DecidePrototypeInput; error?: never }
  | { round: PrototypeReviewRound; error: string; input?: never };

// Only a complete list can override recommendations. In particular, keep
// reservations such as "2b needs discussion" verbatim.
function recommendationOverrides(suffix: string): string[] | null {
  const compact = suffix.replace(/\b(\d+)\s*[)-]\s*(?=[a-z]\b)/gi, "$1");
  const tokens = compact.split(/[\s,;]+/).filter(Boolean);
  return tokens.every(token => /^\d+[a-z)]?$/i.test(token)) ? tokens : null;
}

// Numbers, single option letters and separators only: a list of choices that
// cannot be read in full, such as a dangling "3 -", is never a reservation.
function choiceOnly(words: string): boolean {
  const token = /(?<![\p{L}\p{N}])(?:\d+[a-z]?|[a-z])(?![\p{L}\p{N}])/giu;
  return /\d/.test(words) && !/[\p{L}\p{N}]/u.test(words.replace(token, ""));
}

/** Structured choices are conveniences; every remaining word is an owner note. */
export function parsePrototypeAnswer(round: PrototypeReviewRound, text: string, replyContext = false): PrototypeAnswerMatch {
  const originalReply = unescapeTelegramPrototypeReply(text);
  const refs = originalReply.match(fullReference) ?? [];
  if ((originalReply.match(legacyReference) ?? []).length) return { round, error: "це старе посилання не підтверджує раунд; відкрийте повний раунд у Delegatus" };
  if (!refs.length && !replyContext) return { round, error: "додайте посилання на раунд" };
  if (refs.length && (refs.length !== 1 || refs[0]!.toLowerCase() !== prototypeReference(round).toLowerCase())) return { round, error: "вкажіть один раунд" };
  if (prototypeTextLength(originalReply) > 20_000) return { round, error: "скоротіть відповідь до 20000 символів" };
  const body = originalReply.replace(/^\s*Прототип «[^»]*»\s*/iu, "").replace(fullReference, "");
  const questions = round.questions ?? [];
  const chosen = new Set<number>();
  const selected = new Map<string, PrototypeAnswer>();
  const notes: string[] = [];
  const otherTokens: string[] = [];
  let recommended = false;
  let reservation: string | undefined;
  let notesBeforeRecommendation = 0;
  let ambiguous = false;
  for (const part of body.matchAll(/[^·\n]+/g)) {
    const segment = part[0].trim();
    if (!segment) continue;
    // Once the recommendation marker has appeared, every later segment is
    // owner text, even when it happens to look like a copied control.
    if (recommended) { notes.push(segment); continue; }
    const choice = /^варіант(?:и)?\s+([1-9](?:\s*,\s*[1-9])*)$/i.exec(segment);
    if (choice && choice[1]!.split(",").every(n => round.variants.some(v => v.number === Number(n)))) {
      choice[1]!.split(",").forEach(n => chosen.add(Number(n)));
      continue;
    }
    const heading = /^(?:відповіді|ответы|answers)(?:\s+|$)/i;
    const explicitAnswerList = heading.test(segment);
    let words = segment.replace(heading, "");
    const recommendation = /^(?:рекомендовані|рекомендованные|рекомендованное|recommended)(?=$|[^\p{L}\p{N}_])/iu.exec(words);
    if (recommendation && questions.length) {
      recommended = true;
      words = words.slice(recommendation[0].length);
      const overrides = recommendationOverrides(words);
      if (overrides === null && choiceOnly(words)) { ambiguous = true; continue; }
      if (overrides === null || !words.trim()) {
        notesBeforeRecommendation = notes.length;
        reservation = body.slice(part.index + part[0].indexOf(segment) + segment.length - words.length).replace(/^\r?\n/, "");
        if (words.trim()) notes.push(words);
        continue;
      }
      if (overrides.some(token => !/^[1-9]\d*[a-z]$/i.test(token))) ambiguous = true;
      words = overrides.join(" ");
    }
    const completeShorthand = /^(?:[1-9]\d*\s*(?::\s*)?[a-z]+\+?)(?:[\s,;]+[1-9]\d*\s*(?::\s*)?[a-z]+\+?)*$/iu.test(words.trim());
    const canParseBundle = explicitAnswerList || completeShorthand;
    words = words.replace(/(?<![\p{L}\p{N}_])([1-9]\d*)(\s*(?::\s*)?)([a-z]+\+?|\+)(?![\p{L}\p{N}_])/giu, (token, number: string, gap: string, letters: string, offset: number) => {
      // A number followed by prose is a custom answer. Spaced bundles such as
      // "2: ab" are shorthand only in an Answers list or a complete shorthand expression.
      if ((!canParseBundle && offset !== 0) || (gap && !canParseBundle)) return token;
      const q = questions[Number(number) - 1];
      const options = [...letters.replace("+", "").toLowerCase()].map(c => c.charCodeAt(0) - 97);
      const prior = q && selected.get(q.id);
      if (!q || (prior && (!q.multiple || options.some(i => prior.options.includes(i)))) || new Set(options).size !== options.length || options.some(i => i >= q.options.length)
        || (!q.multiple && options.length > 1)) { ambiguous = true; return token; }
      selected.set(q.id, { questionId: q.id, options: [...(prior?.options ?? []), ...options], ...(letters.includes("+") || prior?.other ? { other: true as const } : {}) });
      if (letters.includes("+")) otherTokens.push(token);
      return "";
    });
    if (words.split(/[,;]/).some(fragment => /^\d+\s*[:.)—–-]?$/.test(fragment.trim()))) ambiguous = true;
    const remaining = words.replace(/^[\s,;]+|[\s,;]+$/g, "");
    if (remaining) notes.push(remaining);
  }
  const answerBody = body.replace(/^[\s·]+|[\s·]+$/g, "").replace(/^відповіді\s*/iu, "");
  if (ambiguous || !answerBody || /^[\s.,;?!]+$/.test(answerBody) || /^(?:[a-l]|\d+|так|ні|да|нет|yes|no|ок|ok)[.!?\s]*$/iu.test(answerBody))
    return { round, error: "уточніть питання й варіант, наприклад 1b, 2a, або напишіть власну відповідь" };
  const comment = reservation?.trim() && notes.length > notesBeforeRecommendation
    ? [...notes.slice(0, notesBeforeRecommendation), reservation].join("\n")
    : notes.join("\n") || (recommended ? otherTokens.join(" ") : "");
  const answers = questions.map(q => {
    const answer = selected.get(q.id);
    if (answer) return recommended && answer.other && !answer.options.length
      ? { ...answer, options: recommendedAnswers([q])[0]!.options } : answer;
    return recommended ? recommendedAnswers([q])[0]! : { questionId: q.id, options: [], other: true as const };
  });
  for (const note of notes) {
    const numbered = [...note.matchAll(/(?<![\p{L}\p{N}_])([1-7])\s*[:.)—–-]\s*/gu)];
    const named = questions.filter(q => note.toLowerCase().includes(q.text.toLowerCase()));
    const parts = numbered.length ? numbered.map((match, i) => ({
      question: Number(match[1]) - 1, text: note.slice(match.index, numbered[i + 1]?.index).trim().replace(/[;,]$/, ""),
    })) : named.length === 1 ? [{ question: questions.indexOf(named[0]!), text: note }] : [];
    for (const part of parts) {
      const answer = answers[part.question];
      if (!answer) continue;
      answer.customText = [answer.customText, part.text].filter(Boolean).join("\n");
      if (!recommended) answer.other = true;
    }
  }
  // Unanswered questions retain the owner's full custom reply.
  const needsCustom = !recommended && answers.some(a => a.other);
  const input: DecidePrototypeInput = { reviewId: round.id, chosen: [...chosen], originalReply,
    comment: comment || (needsCustom || (!questions.length && !chosen.size) ? originalReply : ""),
    ...(questions.length ? recommended && !comment && !selected.size ? { skip: true as const } : { answers } : {}),
    ...(recommended && comment ? { recommendedWithReservation: true as const } : {}) };
  if (input.answers) input.answers = normalizePrototypeAnswers(questions, input.answers, input.comment, true);
  return { round, input };
}

/** Current posts reserve line two. Ignore references in project names and
    let the parser refuse a pasted answer addressed to another form. */
export function prototypeFormHeader(postText: string): string | undefined {
  const [heading, second] = normalizeTelegramAnswer(postText).split("\n", 2);
  return /^#?\s*🧪 /.test(heading ?? "") && second && second.match(fullReference)?.[0] === second
    ? second : undefined;
}

export type PrototypeRoute = PrototypeAnswerMatch | { round: PrototypeReviewRound; closed: "decided" | "expired" } | "unavailable";

/** Reserve the owner message even when its form can no longer take an answer.
    Only an unaddressed message may continue to project routing. */
export function routePrototypeAnswer(text: string, tasks?: readonly BoardTask[], replayReviewId?: string,
  seatRounds?: readonly PrototypeReviewRound[], replyToText?: string): PrototypeRoute | null {
  const normalized = normalizeTelegramAnswer(text);
  const parent = normalizeTelegramAnswer(replyToText ?? "");
  const explicit = /#proto-pr_/i.test(normalized);
  if (!explicit && !/#proto-pr_/i.test(parent)) return null;

  const header = prototypeFormHeader(parent);
  const identity = header ?? (explicit ? normalized : parent);
  const references = identity.match(fullReference) ?? [];
  if (identity.match(legacyReference) || (!explicit && new Set(references.map(ref => ref.toLowerCase())).size !== 1))
    return "unavailable";
  const ref = references[0]?.toLowerCase();
  if (!ref) return "unavailable";
  const matches: Array<{ task?: BoardTask; round: PrototypeReviewRound }> = [
    ...(tasks ?? loadTasksForList()).flatMap(task => (task.prototypeReviews ?? []).filter(round => prototypeReference(round) === ref).map(round => ({ task, round }))),
    ...(seatRounds ?? loadSeatRounds()).filter(round => prototypeReference(round) === ref).map(round => ({ round })),
  ];
  if (matches.length !== 1) return "unavailable";
  const { task, round } = matches[0]!;
  if (round.supersededBy) return null;
  const replay = replayReviewId === round.id && !!round.decision;
  const current = !round.decision || round.decision.decidedBy?.kind === "legatus";
  if (task && runsElsewhere(task)) return "unavailable";
  if (!replay && !current) return { round, closed: "decided" };
  if (!replay && task && task.prototypeReviews?.at(-1)?.id !== round.id) return { round, closed: "expired" };
  return parsePrototypeAnswer(round, text, !explicit);
}

/** Callers looking for an actionable match exclude closed or missing rounds. */
export function matchPrototypeAnswer(text: string, tasks?: readonly BoardTask[], replayReviewId?: string,
  seatRounds?: readonly PrototypeReviewRound[], replyToText?: string): PrototypeAnswerMatch | null {
  const route = routePrototypeAnswer(text, tasks, replayReviewId, seatRounds, replyToText);
  return route && route !== "unavailable" && !("closed" in route) ? route : null;
}
