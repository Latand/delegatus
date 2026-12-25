/* One way to look for a rule by words, for the server's lists and for a row
   that the window holds itself. Every word has to stand in the text, the
   reason or the id. */

const folded = (text: string) => text.normalize("NFKC").toLocaleLowerCase();
export const searchWords = (search: string) => folded(search).split(/\s+/u).filter(Boolean);
export function ruleSays(rule: { id: string; rule?: string | null; why?: string | null }, words: readonly string[]): boolean {
  if (!words.length) return true;
  const text = folded(`${rule.rule ?? ""}\n${rule.why ?? ""}\n${rule.id}`);
  return words.every(word => text.includes(word));
}
