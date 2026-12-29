/**
 * Realtime dictation shows its unfinished words after the typed draft in the
 * same field. The field stays editable: an edit before those words changes the
 * draft, and an edit that touches them is refused, because the provider still
 * owns them and will commit its own final text for them.
 */

/** A blank line or trailing spaces belong to the editor. Add a separator
    only when the draft has none, for both previews and committed speech. */
export function speechPrefix(draft: string): string {
  return draft && !/\s$/.test(draft) ? draft + " " : draft;
}

export function composeLiveField(draft: string, live: string): string {
  return live ? speechPrefix(draft) + live : draft;
}

/**
 * The draft an edited field value stands for, or null when the edit changed
 * the unfinished words. The words must still end the value unchanged; only a
 * separator inserted by the preview can be stripped from the edited value.
 */
export function draftFromLiveField(value: string, live: string, previousDraft?: string): string | null {
  if (!live) return value;
  if (!value.endsWith(live)) return null;
  const head = value.slice(0, value.length - live.length);
  if (previousDraft !== undefined && speechPrefix(previousDraft) === previousDraft) return head;
  return head.endsWith(" ") ? head.slice(0, -1) : head;
}
