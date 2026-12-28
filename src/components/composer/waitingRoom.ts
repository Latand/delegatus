/* How the pictures waiting in the field stand (docs/design/conversation-rewrite,
   "Pictures"): each one whole at its own proportions, in up to two rows with
   its number beside it, or in one line across the width with the numbers under
   them. */

/** A tile's height, and the narrowest a finger can find. */
export const TILE_PX = 55;
const TILE_LEAST_PX = 44;
/** The number beside a tile with its gap, and the gap between tiles. */
const NUMBER_PX = 16;
const GAP_PX = 10;
export const LINE_GAP_PX = 4;
/** One line of pictures: at most this tall, and never so low that they cannot be told apart. */
const LINE_MOST_PX = 56;
const LINE_LEAST_PX = 30;
/** What the count of the pictures left out needs at the end of the line. */
const REST_PX = 40;

/** How many rows the tiles take in `width`. */
export function tileRows(proportions: readonly number[], width: number): number {
  let rows = 1;
  let used = 0;
  for (const proportion of proportions) {
    const tile = Math.max(TILE_LEAST_PX, NUMBER_PX + TILE_PX * proportion);
    const needed = used === 0 ? tile : used + GAP_PX + tile;
    if (needed <= width || used === 0) { used = needed; continue; }
    rows += 1;
    used = tile;
  }
  return rows;
}

/** One line of whole pictures: their height, and how many of them it holds. */
export function pictureLine(proportions: readonly number[], width: number): { height: number; shown: number } {
  const fit = (count: number) => {
    const room = width - LINE_GAP_PX * (count - 1) - (count < proportions.length ? REST_PX : 0);
    return Math.floor(room / proportions.slice(0, count).reduce((sum, proportion) => sum + proportion, 0));
  };
  let shown = proportions.length;
  while (shown > 1 && fit(shown) < LINE_LEAST_PX) shown -= 1;
  return { height: Math.max(12, Math.min(LINE_MOST_PX, fit(shown))), shown };
}
