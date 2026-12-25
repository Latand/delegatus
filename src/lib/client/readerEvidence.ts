/**
 * In which order this page learned who is reading.
 *
 * The cookie can move to another member, and a member can lose a project,
 * between two requests of one page. Every answer about the reader therefore
 * carries the moment it was asked, and every catalog the moment it named the
 * reader it was served to (`FILES_AUTHORITY_HEADER`). An answer asked before a
 * catalog named somebody else says nothing about who is reading now.
 */
let clock = 0;
let named: { stamp: string; at: number } | null = null;

/** The moment a question about the reader leaves; later ones are larger. */
export const askReader = (): number => ++clock;

/** A catalog arrived, served to the reader `stamp` names. */
export function noteServedReader(stamp: string): void {
  named = { stamp, at: ++clock };
}

/** Whether a catalog named another reader after the question of `asked` left. */
export const readerOvertaken = (stamp: string, asked: number): boolean => named !== null && named.at > asked && named.stamp !== stamp;
