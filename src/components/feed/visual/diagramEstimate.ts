/*
 * How large a diagram will be, read from its text before any layout runs
 * (docs/investigations/intelligent-ui.md, section 3, "Performance": a
 * component reserves a height while it is queued). A diagram's real size is
 * only known after layout, so the queued row reserves this estimate, at the
 * scale the drawing would be shown at in the room it has, and takes the
 * drawing's own height afterwards. The constants are fitted to the
 * renderer's configuration in src/diagram-frame/renderer.ts; the prototype
 * measures the difference that remains (README.md, "Height while queued").
 */

const MIN = 120;
const MAX = 900;

const ARROW = /\s*(?:--[^->\n]*-->|-->|---|-\.->|-\.-|==>|--o|--x)\s*(?:\|[^|\n]*\|)?\s*/;
const NODE = /^\s*(\[\*\]|[^\s[\](){}|"]+)(?:\s*(\[\(|\(\[|\[\[|\[|\(\(|\(|\{\{|\{)[^\n]*?)?\s*$/;

interface Graph { edges: [string, string][]; diamonds: Set<string>; groups: number }

function readGraph(lines: string[], state: boolean): Graph {
  const graph: Graph = { edges: [], diamonds: new Set(), groups: 0 };
  for (const line of lines) {
    if (/^\s*(subgraph|state\s+.*\{)/.test(line)) graph.groups++;
    /* A state transition's label follows a colon; it is no part of the target. */
    const text = state ? line.replace(/:.*$/, "") : line;
    const parts = text.split(new RegExp(ARROW.source, "g"));
    if (parts.length < 2) continue;
    const ids = parts.map((part) => {
      const found = part.match(NODE);
      if (!found) return null;
      if (found[2] === "{") graph.diamonds.add(found[1]);
      return found[1];
    });
    for (let i = 0; i + 1 < ids.length; i++) {
      const [from, to] = [ids[i], ids[i + 1]];
      if (!from || !to) continue;
      /* The start and the end of a state diagram are two different points. */
      graph.edges.push([state && from === "[*]" ? "[*]start" : from, state && to === "[*]" ? "[*]end" : to]);
    }
  }
  return graph;
}

/** Nodes on the longest path that follows no edge back to a node already on it, and the most nodes that share one rank. */
function ranks(edges: [string, string][]): { deep: number; wide: number } {
  const next = new Map<string, string[]>();
  for (const [from, to] of edges) next.set(from, [...(next.get(from) ?? []), to]);
  const depth = new Map<string, number>();
  const open = new Set<string>();
  const walk = (node: string): number => {
    const known = depth.get(node);
    if (known !== undefined) return known;
    if (open.has(node)) return 0;
    open.add(node);
    let longest = 0;
    for (const to of next.get(node) ?? []) longest = Math.max(longest, walk(to));
    open.delete(node);
    depth.set(node, longest + 1);
    return longest + 1;
  };
  let longest = 0;
  for (const node of next.keys()) longest = Math.max(longest, walk(node));
  for (const [, to] of edges) walk(to);
  const perRank = new Map<number, number>();
  for (const rank of depth.values()) perRank.set(rank, (perRank.get(rank) ?? 0) + 1);
  return { deep: longest, wide: Math.max(1, ...perRank.values()) };
}

/**
 * The drawing's size in CSS px at full size, estimated from its text. With a
 * `room` the usual layout is too wide for, it is the size of the closer
 * layout the renderer tries next, and of the one from the top down for a
 * flowchart that runs sideways.
 */
export function estimateDiagramSize(source: string, room = Infinity): { width: number; height: number } {
  const usual = estimate(source);
  if (usual.width <= room) return usual;
  const close = { width: Math.round(usual.width * CLOSE.width), height: Math.max(MIN, Math.round(usual.height * CLOSE.height)) };
  if (close.width <= room || !SIDEWAYS.test(source)) return close;
  const down = estimate(source.replace(SIDEWAYS, "$1TB"));
  const turned = { width: Math.round(down.width * CLOSE.width), height: Math.max(MIN, Math.round(down.height * CLOSE.height)) };
  return turned.width < close.width ? turned : close;
}

/** What the renderer's closer layout keeps of the usual one's measures. */
const CLOSE = { width: 0.78, height: 0.8 };
const SIDEWAYS = /^(\s*(?:flowchart|graph)\s+)(?:LR|RL)\b/m;

function estimate(source: string): { width: number; height: number } {
  const lines = source.split("\n").filter((line) => line.trim() && !/^\s*(%%|accTitle|accDescr|---)/.test(line));
  const head = lines.find((line) => /^\s*(sequenceDiagram|stateDiagram|flowchart|graph)\b/.test(line)) ?? "";
  let height: number;
  let width: number;
  if (/sequenceDiagram/.test(head)) {
    const messages = lines.filter((line) => /-{1,2}(>>|>|x|\))/.test(line));
    const notes = lines.filter((line) => /^\s*note\b/i.test(line)).length;
    const blocks = lines.filter((line) => /^\s*(loop|alt|opt|par|critical|break|rect)\b/.test(line)).length;
    /* Everyone who is declared or who sends or receives a message has a column. */
    const who = new Set<string>();
    for (const line of lines) {
      const declared = line.match(/^\s*(?:participant|actor)\s+(\S+)/);
      if (declared) who.add(declared[1]!);
    }
    for (const line of messages) {
      const ends = line.match(/^\s*([^\s:>-]+)\s*-{1,2}(?:>>|>|x|\))\s*([^\s:]+)/);
      if (ends) { who.add(ends[1]!); who.add(ends[2]!); }
    }
    height = 80 + messages.length * 44 + notes * 44 + blocks * 22;
    width = Math.max(1, who.size) * 148 + 76;
  } else {
    const state = /stateDiagram/.test(head);
    const graph = readGraph(lines, state);
    const sideways = /\b(LR|RL)\b/.test(head) || lines.some((line) => /^\s*direction\s+(LR|RL)\b/.test(line));
    const { deep: found, wide } = ranks(graph.edges);
    const deep = Math.max(1, found);
    if (sideways) {
      /* Laid out sideways, the two measures swap: one column per rank, one row per node of the fullest rank. */
      height = 40 + wide * 60 + graph.groups * 47;
      width = 40 + deep * 170 + graph.groups * 60;
    } else {
      /* One row per rank and one gap between ranks; a decision is drawn as a tall diamond and a group adds its frame and title. */
      height = 20 + deep * (state ? 32 : 40) + (deep - 1) * (state ? 53 : 40) + graph.diamonds.size * 88 + graph.groups * 47;
      width = wide * 170 + graph.groups * 60;
    }
  }
  return { width: Math.round(Math.max(MIN, Math.min(2 * MAX, width))), height: Math.round(Math.max(MIN, Math.min(MAX, height))) };
}
