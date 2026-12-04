import { loadTasksForList } from "@/lib/tasks/store";
import { runsElsewhere } from "@/lib/links/linked";
import { normalizePrototypeAnswers, recommendedAnswers } from "./questions";
import { FULL_TELEGRAM_PROTOTYPE_REFERENCE as fullReference, LEGACY_TELEGRAM_PROTOTYPE_REFERENCE as legacyReference,
  hasTelegramPrototypeReference, unescapeTelegramPrototypeReply } from "./reference";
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
    const explicitAnswerList = /^відповіді(?:\s+|$)/i.test(segment);
    let words = segment.replace(/^відповіді(?:\s+|$)/i, "");
    const recommendation = /^(?:рекомендовані|рекомендованные|рекомендованное|recommended)(?=$|[^\p{L}\p{N}_])/iu.exec(words);
    if (recommendation && questions.length) {
      recommended = true;
      words = words.slice(recommendation[0].length);
      notesBeforeRecommendation = notes.length;
      reservation = body.slice(part.index + part[0].indexOf(segment) + segment.length - words.length).replace(/^\r?\n/, "");
      if (words.trim()) notes.push(words);
      continue;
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
  if (ambiguous || !answerBody || /^(?:[a-l]|\d+|так|ні|да|нет|yes|no|ок|ok)[.!?\s]*$/iu.test(answerBody))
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

/** Match all retained rounds before filtering: a short-reference collision refuses identity.
    An owner may replace Legatus's answer. Replaying a human answer requires the runner's saved request. */
export function matchPrototypeAnswer(text: string, tasks: readonly BoardTask[] = loadTasksForList(), replayReviewId?: string,
  seatRounds: readonly PrototypeReviewRound[] = loadSeatRounds(), replyToText?: string): PrototypeAnswerMatch | null {
  const explicit = hasTelegramPrototypeReference(normalizeTelegramAnswer(text));
  const identity = explicit ? text : replyToText ?? "";
  const normalizedIdentity = normalizeTelegramAnswer(identity);
  const allReferences = normalizedIdentity.match(fullReference) ?? [];
  // Current decision forms place their canonical reference on a dedicated
  // line. Ignore incidental references in project/task names on that parent.
  const identityLines = normalizedIdentity.split("\n").map(line => line.trim());
  // Current forms reserve line 2 for the canonical reference, independently
  // of the project and task lines. Keep project text out
  // of identity parsing even when its valid display name contains a ref.
  const headerLine = identityLines[1];
  const headerReference = /^#?\s*🧪 /.test(identityLines[0] ?? "") && headerLine
    && headerLine.match(fullReference)?.[0] === headerLine ? headerLine : undefined;
  if (explicit && (normalizedIdentity.match(legacyReference) ?? []).length) return null;
  if (!explicit && !headerReference && (normalizedIdentity.match(legacyReference) ?? []).length) return null;
  const references = !explicit && headerReference ? [headerReference] : allReferences;
  if (!explicit && new Set(references.map(ref => ref.toLowerCase())).size !== 1) return null;
  const line = !explicit && headerReference ? headerReference : references[0];
  const ref = line?.match(fullReference)?.[0].toLowerCase();
  if (!ref) return null;
  const matches: Array<{ task?: BoardTask; round: PrototypeReviewRound }> = [
    ...tasks.flatMap(task => (task.prototypeReviews ?? []).filter(round => prototypeReference(round) === ref).map(round => ({ task, round }))),
    ...seatRounds.filter(round => prototypeReference(round) === ref).map(round => ({ round })),
  ];
  if (matches.length !== 1) return null;
  const { task, round } = matches[0]!;
  if (round.supersededBy) return null;
  const replay = replayReviewId === round.id && !!round.decision;
  const current = !round.decision || round.decision.decidedBy?.kind === "legatus";
  if (task ? runsElsewhere(task) || (!replay && (!current || task.prototypeReviews?.at(-1)?.id !== round.id))
    : !current && !replay) return null;
  return parsePrototypeAnswer(round, text, !explicit);
}
