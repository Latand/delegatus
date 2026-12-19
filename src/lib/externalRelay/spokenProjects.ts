import type { NamedProjectDirectory } from "@/lib/projects/nameResolution";

/**
 * Recognises a project the owner names in chat words, in Latin, Ukrainian or
 * Russian spelling. Both sides are reduced to one sound-alike form, so a
 * Cyrillic spelling of a Latin project name reaches the same form. The caller
 * acts only when exactly one allowed project fits; several or none is a
 * question back to the owner, never a guess.
 */

const CYRILLIC: Readonly<Record<string, string>> = {
  а: "a", б: "b", в: "v", г: "h", ґ: "g", д: "d", е: "e", є: "ie", ё: "e", ж: "zh", з: "z", и: "i", і: "i", ї: "i",
  й: "i", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "s",
  ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "i", ь: "", э: "e", ю: "iu", я: "ia",
};

/** One sound-alike form for a single word. */
export function spokenForm(word: string): string {
  let text = [...word.normalize("NFKC").toLowerCase()].map(letter => CYRILLIC[letter] ?? letter).join("");
  text = text.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]/g, "");
  text = text
    .replace(/e[ae]/g, "i").replace(/oo/g, "u").replace(/ts/g, "s").replace(/ph/g, "f").replace(/ck/g, "k").replace(/q/g, "k").replace(/x/g, "ks").replace(/w/g, "v")
    .replace(/c(?=[eiy])/g, "s").replace(/c/g, "k")
    .replace(/kh/g, "h").replace(/g/g, "h")
    .replace(/[yj]/g, "i");
  return text.replace(/(.)\1+/g, "$1");
}

/** Spoken words of a chat message: mentions, commands and links say nothing about a project. */
export function messageWords(text: string): string[] {
  const plain = text.replace(/https?:\/\/\S+/giu, " ").replace(/(^|\s)[@/][\p{L}\p{N}_]+/gu, " ");
  return (plain.match(/[\p{L}\p{N}]+/gu) ?? []).map(spokenForm).filter(Boolean);
}

/** Spoken forms of every word of a name, split by separators and camel case.
 * A word with no supported letters keeps an empty form. */
function nameForms(name: string): string[] {
  const split = name.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2");
  return (split.match(/[\p{L}\p{N}]+/gu) ?? []).map(spokenForm);
}

/** Words of a project name: separators and camel case split it. */
export function nameWords(name: string): string[] {
  return nameForms(name).filter(Boolean);
}

/** The same word, allowing a short case ending after its stem: «Мерідії»,
 * «Мерідію» and «Атласу» name Meridia and Atlas. */
export function sameSpokenWord(said: string, name: string): boolean {
  if (said === name) return true;
  const stem = name.replace(/[aeiou]+$/, "");
  return stem.length >= 4 && said.startsWith(stem) && /^[aeiouhmv]{0,3}$/.test(said.slice(stem.length));
}

function containsRun(words: readonly string[], run: readonly string[]): boolean {
  if (!run.length || run.length > words.length) return false;
  for (let start = 0; start + run.length <= words.length; start++) {
    if (run.every((word, index) => sameSpokenWord(words[start + index]!, word))) return true;
  }
  return false;
}

/** Leading words too common to name one project on their own. */
const GENERIC_HEADS = new Set(["project", "проєкт", "проект", "service", "server", "app", "bot", "api", "web", "site", "docs",
  "test", "main", "core", "client", "backend", "frontend", "mobile", "data", "repo", "agent", "tools"].map(spokenForm));

/** A spelling the owner could say: not a key, a path or a remote. */
function sayable(spelling: string): boolean {
  return !/[/\\:]/.test(spelling) && !/^(?:repo|dir)-[a-f0-9]{7,}$/i.test(spelling);
}

/** How the words name this project spelling: the whole name, or only the
 * leading word of a several-word name ("Meridia" for "MeridiaCompose"). */
export function wordsNameSpelling(words: readonly string[], spelling: string): "full" | "head" | null {
  if (!sayable(spelling)) return null;
  const run = nameWords(spelling);
  if (!run.length) return null;
  if (run.join("").length >= 3 && containsRun(words, run)) return "full";
  return run.length > 1 && run[0]!.length >= 4 && !GENERIC_HEADS.has(run[0]!)
    && words.some(word => sameSpokenWord(word, run[0]!)) ? "head" : null;
}

/** Every allowed project the text names, sorted. Whole-name mode requires the
 * spelling or its short form to account for every word of the input. A leading
 * word fit drops out when a full fit used that same word. */
export function spokenProjectMatches(text: string, directory: Pick<NamedProjectDirectory, "names" | "labels" | "canonical">,
  allowed: ReadonlySet<string>, { wholeName = false } = {}): string[] {
  // Whole-name mode accounts for every written word: a word with no supported
  // letters (another script, say) cannot drop out and leave a bare project name.
  const words = wholeName ? nameForms(text) : messageWords(text);
  if (!words.length || words.some(word => !word)) return [];
  const full = new Set<string>(), used = new Set<string>(), head = new Map<string, Set<string>>();
  const consider = (spelling: string, projects: Iterable<string>) => {
    const fitting = [...projects].map(project => directory.canonical(project)).filter(project => allowed.has(project));
    if (!fitting.length) return;
    const fit = wordsNameSpelling(words, spelling);
    if (!fit) return;
    const run = nameWords(spelling);
    if (wholeName && words.length !== (fit === "full" ? run.length : 1)) return;
    for (const project of fitting) {
      if (fit === "full") { full.add(project); for (const word of run) used.add(word); }
      else head.set(project, new Set([...(head.get(project) ?? []), run[0]!]));
    }
  };
  for (const [spelling, projects] of directory.names) consider(spelling, projects);
  for (const [project, label] of directory.labels) consider(label, [project]);
  const found = new Set(full);
  for (const [project, leads] of head) if ([...leads].some(word => !used.has(word))) found.add(project);
  return [...found].sort();
}

/** True when every word of the label already appears, in order, in these words. */
export function labelInWords(words: readonly string[], label: string): boolean {
  const run = nameWords(label);
  return run.length > 0 && containsRun(words, run);
}

/** The owner's own spelling of the label's leading word, as typed. */
export function ownerSpelling(text: string, label: string): string | null {
  const head = nameWords(label)[0];
  if (!head) return null;
  const plain = text.replace(/https?:\/\/\S+/giu, " ").replace(/(^|\s)[@/][\p{L}\p{N}_]+/gu, " ");
  return (plain.match(/[\p{L}\p{N}]+/gu) ?? []).find(word => sameSpokenWord(spokenForm(word), head)) ?? null;
}

export type RelayLanguage = "uk" | "ru" | "en";

/** The language of the first text that has words once mentions and links are removed. */
export function relayLanguage(texts: readonly (string | null | undefined)[], fallback: RelayLanguage = "en"): RelayLanguage {
  for (const text of texts) {
    const plain = (text ?? "").replace(/https?:\/\/\S+/giu, " ").replace(/(^|\s)[@/][\p{L}\p{N}_]+/gu, " ");
    if (!/\p{L}/u.test(plain)) continue;
    if (!/\p{Script=Cyrillic}/u.test(plain)) return "en";
    if (/[іїєґ]/iu.test(plain)) return "uk";
    return /[ыэъё]/iu.test(plain) ? "ru" : "uk";
  }
  return fallback;
}
