/**
 * Realtime dictation shows its unfinished words after the typed draft in the
 * same field. The field stays editable: an edit before those words changes the
 * draft, and an edit that touches them is refused, because the provider still
 * owns them and will commit its own final text for them.
 */

/** What the field shows: the draft, one space, then the unfinished words. */
export function composeLiveField(draft: string, live: string): string {
  return live ? (draft ? draft.trimEnd() + " " : "") + live : draft;
}

/**
 * The draft an edited field value stands for, or null when the edit changed
 * the unfinished words. The words must still end the value unchanged; the one
 * space that separates them from the draft is not part of the draft.
 */
export function draftFromLiveField(value: string, live: string): string | null {
  if (!live) return value;
  if (!value.endsWith(live)) return null;
  const head = value.slice(0, value.length - live.length);
  return head.endsWith(" ") ? head.slice(0, -1) : head;
}
