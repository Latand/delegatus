import { isFunctionWord, queryUnits, type QueryUnit } from "@/lib/search/queryUnits";

/* One ranking for everything search_memory reads. An entry scores by which
   query words it holds and how rare each one is, so a question finds the rule
   that shares its telling words. */

/** Words of a question that say nothing about its subject, beside the shared function words. */
const QUESTION_WORDS = new Set(queryUnits((
  "how what when where which who why should can could would will do does did has have had i me my we our you your "
  + "if then than there so any all one only must need want please after before into about while without "
  + "як чому коли де який яка яке які чи якщо щоб потрібно треба можна мені ми він вона вони після перед під при вже ця цій цього цьому ці без "
  + "как почему когда где какой какая какие ли если чтобы нужно надо можно мне мы он она они после перед при уже эта этой этого этом эти без"
).replaceAll(" ", "\n")).map(unit => unit.label));
/** don't, what's */
const CONTRACTION = /^[a-z]+'(?:t|s|d|m|re|ve|ll)?\*$/u;
/** A long text is searched by the rarest words of its opening; the phrase check still reads all of it. */
const OPENING_UNITS = 32;
const RANKED_UNITS = 12;
/** A long question never matches in full: this many of its words make a full match. */
const FULL_MATCH_UNITS = 8;
const STRONG_SHARE = 0.5;
const RELATED_SHARE = 0.2;
const ONE_WORD_SHARE = 0.3;

const RULE_ID = /^(?:r_)?[a-f0-9]{16}$/u;
const APOSTROPHE = /(?<=\p{L})['’ʼ](?=\p{L})/gu;
const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}\p{M}_#]+/gu) ?? [];

export interface MemoryQuery {
  units: QueryUnit[];
  phrase: string | null;
  /** No word of the query tells its subject: only an entry that holds them all is a hit, and a weak one. */
  small: boolean;
}
export function memoryQuery(query: string): MemoryQuery {
  // A compound term is its words here: an entry may hold them apart.
  const all = queryUnits(query.replace(/[^\p{L}\p{N}\p{M}\p{Co}_#"'’ʼ]+/gu, " ")).map(unit => {
    if (unit.quoted) return unit;
    if (!unit.phrase) {
      // змінювати, змінюйте and зміна meet before the verb suffix.
      const label = unit.label.replace(/(?<=\p{Script=Cyrillic}{4})[уюое]ва\*$/u, "*");
      return label === unit.label ? unit : { ...unit, label, terms: [{ term: label.slice(0, -1), prefix: true }] };
    }
    // The index splits пам'ять at the apostrophe; only its last part inflects.
    const stem = unit.label.replace(/(?<= \S+)\S{1,2}$/u, "");
    return { ...unit, label: `${stem.replaceAll(" ", "'")}*`, expression: `"${stem}"*`, terms: [{ term: stem, prefix: true }] };
  });
  const telling = all.filter(unit => !isFunctionWord(unit) && !QUESTION_WORDS.has(unit.label) && !CONTRACTION.test(unit.label));
  // A rule named by its id keeps its place in any length of question.
  telling.sort((a, b) => Number(RULE_ID.test(b.label)) - Number(RULE_ID.test(a.label)));
  const phrase = words(query);
  return { units: (telling.length ? telling : all).slice(0, OPENING_UNITS), phrase: phrase.length > 1 ? ` ${phrase.join(" ")} ` : null, small: !telling.length };
}

const LETTER = /[\p{L}\p{N}\p{M}]/u;
const UNSEGMENTED = /[^\p{Script=Latin}\p{Script=Cyrillic}\p{M}\p{N}_#]/u;
/** How far a word shorter than a stem may run on: gate → gates, log → logs but not logic. */
const reach = (term: string) => !/^\p{L}+$/u.test(term) ? 0 : term.length === 4 ? Infinity : term.length === 3 ? 1 : 0;
/** A word of the text starts with the term and runs on at most `limit` letters:
 * ports is not in "support". The full-text index matches the same way. */
function holdsWord(text: string, term: string, limit = reach(term)): boolean {
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) {
    if (at > 0 && LETTER.test(text[at - 1]!)) continue;
    let end = at + term.length, extra = 0;
    while (extra <= limit && end < text.length && LETTER.test(text[end]!)) { end++; extra++; }
    if (extra <= limit) return true;
  }
  return false;
}
function holds(text: string, unit: QueryUnit): boolean {
  if (unit.phrase) return unit.quoted ? ` ${words(text).join(" ")} `.includes(` ${unit.label} `) : holdsWord(text.replace(APOSTROPHE, " "), unit.terms[0]!.term, Infinity);
  return unit.terms.some(({ term, prefix }) => UNSEGMENTED.test(term) ? text.includes(term) : holdsWord(text, term, prefix ? Infinity : undefined));
}

/** The words worth ranking by, given how many index entries hold each. */
export function rarestUnits(query: MemoryQuery, counts: readonly number[]): { query: MemoryQuery; counts: number[] } {
  const kept = query.units.map((_, i) => i).sort((a, b) => counts[a]! - counts[b]!).slice(0, RANKED_UNITS).sort((a, b) => a - b);
  return { query: { ...query, units: kept.map(i => query.units[i]!) }, counts: kept.map(i => counts[i]!) };
}

/** What an entry must contain for any of these words to be in it; a cheap first pass over raw text. */
export const unitTerms = (query: MemoryQuery) => query.units.flatMap(unit => unit.phrase
  ? [unit.terms[0]!.term.split(" ")[0]!] : unit.terms.map(({ term }) => term));
/** The same words for the full-text index. */
export const unitExpression = (unit: QueryUnit) => unit.phrase ? unit.expression
  : unit.terms.map(({ term, prefix }) => `"${term}"${prefix || reach(term) ? "*" : ""}`).join(" OR ");

export interface MemoryDocument {
  id: string;
  /** What a hit shows. */
  text: string;
  /** Text found only by opening the entry; a word here counts for half. */
  body?: string;
  /** The index already matched every word of the query here. */
  complete?: boolean;
}
export interface MemoryMatch { match: "exact" | "strong" | "weak"; matched: string[]; missing: string[] }
/** What was searched, matching or not: the index entries, how many of them hold
 * each unit, and the rules. Only a part of the index is read, so documents with
 * a body are counted here and nowhere else. */
export interface SearchedCounts { units: number[]; entries: number; rules: number }

const matchesId = (id: string, term: string) => term.length >= 7 && (id.startsWith(term) || id.startsWith(`r_${term}`));

/** Relevant entries only, best first. Equal scores keep the given order. */
export function rankMemory<T extends MemoryDocument>(query: MemoryQuery, documents: readonly T[], searched: SearchedCounts = { units: [], entries: 0, rules: documents.length }): Array<{ document: T; result: MemoryMatch }> {
  const { units, phrase, small } = query;
  const found = documents.flatMap(document => {
    const text = document.text.toLowerCase(), body = document.body?.toLowerCase() ?? "";
    const levels = units.map(unit => holds(text, unit) ? 1 : document.complete || (body && holds(body, unit)) ? 0.5 : 0);
    const named = units.some(unit => unit.terms.some(({ term }) => matchesId(document.id, term)));
    return named || levels.some(Boolean) ? [{ document, levels, text, body, named }] : [];
  });
  const live = found.filter(entry => entry.document.body === undefined);
  const weights = units.map((_, i) => Math.log(1 + (searched.rules + searched.entries) / (1 + (searched.units[i] ?? 0) + live.filter(entry => entry.levels[i]).length)));
  const whole = weights.reduce((sum, weight) => sum + weight, 0) * Math.min(1, FULL_MATCH_UNITS / units.length);
  const ranked = found.flatMap(({ document, levels, text, body, named }) => {
    const held = units.filter((_, i) => levels[i]);
    const complete = held.length === units.length;
    const exact = named || (complete && phrase !== null && [text, body].some(part => ` ${words(part).join(" ")} `.includes(phrase)));
    const share = levels.reduce((sum: number, level, i) => sum + (level ? weights[i]! : 0), 0) / whole;
    if (!exact && !complete && (small || units.length > 2 && share < (held.length > 1 ? RELATED_SHARE : ONE_WORD_SHARE))) return [];
    const match = exact ? "exact" as const : !small && (complete || (held.length > 1 && share >= STRONG_SHARE)) ? "strong" as const : "weak" as const;
    return [{ document, score: levels.reduce((sum: number, level, i) => sum + level * weights[i]!, 0),
      result: { match, matched: held.map(unit => unit.label), missing: units.filter((_, i) => !levels[i]).map(unit => unit.label) } }];
  });
  const order = { exact: 0, strong: 1, weak: 2 };
  const best = Math.max(0, ...ranked.map(entry => entry.score));
  return ranked.filter(entry => entry.result.match !== "weak" || entry.score >= best / 3)
    .sort((a, b) => order[a.result.match] - order[b.result.match] || b.score - a.score)
    .map(({ document, result }) => ({ document, result }));
}
