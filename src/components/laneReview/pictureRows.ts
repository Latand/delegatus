/* The first page's pictures as rows of tiles. Pure: shapes and the space in,
   sizes out. */

export interface PictureRow {
  height: number;
  /** The width of each tile, in order. */
  widths: number[];
}

/** A picture taller or wider than this, width over height, shows its start. */
const TALLEST = 0.44;
const WIDEST = 2.6;
/** A lone picture may be as flat as it is, down to a strip this many px high. */
const FLATTEST = 96;
/** The least of a picture's height that still tells what it is. */
const SEEN = 0.5;

/**
 * Lays pictures of the given shapes (width over height) out in their order, in
 * at most `most` rows that together take `room` px of a column `width` px wide.
 *
 * A tile has its picture's shape, so no floor is ever seen around a picture. A
 * lone picture is one tile on the column's left edge. Several fill their row
 * from edge to edge; where `high` stops the row before that, the tiles widen to
 * the edge and the pictures lose their feet, as long as half of each is seen.
 * Past that they stay whole, and the row ends where they end. No row of several
 * is lower than `low` for want of width: what does not fit is left out, from
 * the end, and no row holds one picture of several.
 */
export function pictureRows(shapes: readonly number[], { width, room, most, low, high, gap }: {
  width: number;
  room: number;
  most: 1 | 2;
  low: number;
  high: number;
  gap: number;
}): PictureRow[] {
  const { length } = shapes;
  if (!length || width <= 0) return [];
  if (length === 1) {
    const shape = Math.max(TALLEST, Math.min(shapes[0]!, width / FLATTEST));
    const height = Math.min(high, room, width / shape);
    return [{ height: Math.round(height), widths: [Math.round(height * shape)] }];
  }
  const tiles = shapes.map((shape) => Math.min(WIDEST, Math.max(TALLEST, shape)));
  /** The height at which these pictures fill the row. */
  const filled = (from: number, to: number) => (width - gap * (to - from - 1)) / tiles.slice(from, to).reduce((sum, shape) => sum + shape, 0);
  const stands = (from: number, to: number) => to - from <= 2 || filled(from, to) >= low;
  const row = (from: number, to: number, cap: number): PictureRow => {
    const natural = filled(from, to);
    const height = Math.min(cap, natural);
    const across = height / natural >= SEEN ? natural : height;
    return { height: Math.floor(height), widths: tiles.slice(from, to).map((shape) => shape * across) };
  };
  if (stands(0, length)) return [row(0, length, Math.min(high, room))];
  const half = Math.min(high, (room - gap) / 2);
  if (most === 2 && half >= low) {
    for (let last = length; last >= 4; last -= 1) {
      let best: { split: number; apart: number } | null = null;
      for (let split = 2; split <= last - 2; split += 1) {
        if (!stands(0, split) || !stands(split, last)) continue;
        const apart = Math.abs(filled(0, split) - filled(split, last));
        if (!best || apart < best.apart) best = { split, apart };
      }
      if (best) return [row(0, best.split, half), row(best.split, last, half)];
    }
  }
  let last = length;
  while (!stands(0, last)) last -= 1;
  return [row(0, last, Math.min(high, room))];
}
