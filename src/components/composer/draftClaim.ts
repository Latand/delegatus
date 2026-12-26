/**
 * Whether a draft still begins with the words that were sent from it.
 *
 * A send can finish long after Send was pressed, and the operator may have
 * replaced the draft meanwhile. Text alone cannot tell the two apart: «Go»
 * followed by «od morning» and a new «Good morning» are one string. So each
 * edit says where it began, and a claim ends for good with the first edit
 * that reached into the sent words. An edit that cannot say it ends the claim
 * too: words shown twice can be deleted, words taken away cannot be typed back.
 */
export interface DraftClaim {
  readonly owner: string;
  readonly text: string;
  held: boolean;
}

const CLAIM_LIMIT = 64;
/* Outside any composer: the draft can be edited by another mount of it. */
const claims = new Set<DraftClaim>();

function end(claim: DraftClaim): void {
  claim.held = false;
  claims.delete(claim);
}

export function claimDraft(owner: string, draft: string, sent: string): DraftClaim {
  const text = sent.trimEnd();
  const claim: DraftClaim = { owner, text, held: Boolean(text) && draft.startsWith(text) };
  if (claim.held) claims.add(claim);
  if (claims.size > CLAIM_LIMIT) end(claims.values().next().value!);
  return claim;
}

/** `from` is the offset the edit began at, or null when nobody knows. */
export function noteDraftEdit(owner: string, before: string, after: string, from: number | null): void {
  if (before === after) return;
  for (const claim of [...claims]) {
    if (claim.owner === owner && (from === null || from < claim.text.length || !after.startsWith(claim.text))) end(claim);
  }
}

/** Where two texts part: the offset an append began at. */
export function commonStart(before: string, after: string): number {
  let at = 0;
  while (at < before.length && before[at] === after[at]) at += 1;
  return at;
}

/** The draft without the sent words, or whole when they are no longer its own. Ends the claim. */
export function draftWithoutClaim(claim: DraftClaim, draft: string): string {
  const { held } = claim;
  end(claim);
  return held ? draftAfterDelivery(draft, claim.text) : draft;
}

/**
 * Exact draft clearing after an accepted delivery. Removes precisely the
 * delivered text from the front of the draft: text typed while the send was in
 * flight survives, and a stale delivery for text the draft no longer holds
 * leaves it untouched. A longer word that merely begins with the delivered
 * text is such a draft: nothing is ever cut inside a word.
 */
export function draftAfterDelivery(draft: string, delivered: string): string {
  const deliveredTrim = delivered.trim();
  if (!deliveredTrim) return draft;
  const start = draft.trimStart();
  if (!start.startsWith(deliveredTrim)) return draft;
  const rest = start.slice(deliveredTrim.length);
  return rest && !/^\s/.test(rest) ? draft : rest.trimStart();
}
