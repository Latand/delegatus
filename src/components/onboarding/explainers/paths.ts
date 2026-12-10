import type { Pt } from "./scene";

/** Paths on the stage, in absolute M, L and C commands at stage pixels. */

/** A cubic with level ends between two points: horizontal ("h") or vertical ("v") tangents. */
export function curve(a: Pt, b: Pt, level: "h" | "v" = "h", pull = 0.5): string {
  const [x1, y1] = a, [x2, y2] = b;
  if (level === "h") { const dx = (x2 - x1) * pull; return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`; }
  const dy = (y2 - y1) * pull;
  return `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
}
export const line = (...pts: Pt[]) => `M${pts.map(([x, y]) => `${x},${y}`).join(" L")}`;

/** Samples an M/L/C path into a polyline with cumulative lengths. */
export function sample(d: string) {
  const tokens = d.match(/[MLC]|-?\d*\.?\d+(?:e-?\d+)?/g) ?? [];
  const points: Pt[] = [];
  let i = 0, cmd = "M", cur: Pt = [0, 0];
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[MLC]/.test(tokens[i])) cmd = tokens[i++];
    if (cmd === "M") { cur = [num(), num()]; points.push(cur); cmd = "L"; continue; }
    if (cmd === "L") { const p: Pt = [num(), num()]; points.push(p); cur = p; continue; }
    const c1: Pt = [num(), num()], c2: Pt = [num(), num()], p: Pt = [num(), num()];
    for (let k = 1; k <= 32; k++) {
      const t = k / 32, u = 1 - t;
      points.push([u * u * u * cur[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * p[0], u * u * u * cur[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * p[1]]);
    }
    cur = p;
  }
  const lengths = [0];
  for (let k = 1; k < points.length; k++) lengths.push(lengths[k - 1] + Math.hypot(points[k][0] - points[k - 1][0], points[k][1] - points[k - 1][1]));
  const total = lengths.at(-1) || 1;
  const at = (frac: number): { p: Pt; dir: Pt } => {
    const target = Math.min(1, Math.max(0, frac)) * total;
    let k = lengths.findIndex((value) => value >= target);
    if (k <= 0) k = 1;
    const a = points[k - 1], b = points[k];
    const span = lengths[k] - lengths[k - 1] || 1;
    const f = (target - lengths[k - 1]) / span;
    return { p: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], dir: [b[0] - a[0], b[1] - a[1]] };
  };
  return { total, at, start: points[0], end: points.at(-1)! };
}

/** The film's open chevron, about 85 % along the line (design §4.5). */
export function chevron(d: string) {
  const { at } = sample(d);
  const { p, dir } = at(0.85);
  const len = Math.hypot(...dir) || 1;
  const ux = dir[0] / len, uy = dir[1] / len;
  const s = 5;
  return `M${p[0] - ux * s - uy * s},${p[1] - uy * s + ux * s} L${p[0]},${p[1]} L${p[0] - ux * s + uy * s},${p[1] - uy * s - ux * s}`;
}
export function bar(d: string) {
  const { at } = sample(d);
  const { p, dir } = at(1);
  const len = Math.hypot(...dir) || 1;
  const ux = dir[0] / len, uy = dir[1] / len;
  return `M${p[0] - uy * 7},${p[1] + ux * 7} L${p[0] + uy * 7},${p[1] - ux * 7}`;
}

/** The points of a path, for a token that rides it. */
export function along(d: string, n = 16): Pt[] {
  const { at } = sample(d);
  return Array.from({ length: n + 1 }, (_, i) => at(i / n).p.map((v) => Math.round(v * 10) / 10) as Pt);
}
