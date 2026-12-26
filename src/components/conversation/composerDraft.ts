/* The composer's saved draft, for callers that add to it without the composer on the page. */

export const draftKey = (id: string) => "llvDraft:" + id;
export const COMPOSE_EVENT = "llv-compose-draft";

export function appendComposerDraft(id: string, text: string) {
  const key = draftKey(id);
  const prev = sessionStorage.getItem(key) ?? "";
  sessionStorage.setItem(key, prev.trim() ? prev.replace(/\s*$/, "") + "\n\n" + text : text);
  window.dispatchEvent(new CustomEvent(COMPOSE_EVENT, { detail: { path: id } }));
}
