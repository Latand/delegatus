/**
 * Where the card's spend popover opens. It stays inside the board (never the
 * sidebar or the seat pane) and touches its own card: over the card, beside
 * it, or above or below it. The seat's box is a hard exclusion: the board
 * area the bubble is clamped to ends where the seat does, and no place that
 * reaches into the seat is ever offered. The same rows are offered in a
 * stacked arrangement and in a compact one, the providers side by side, which
 * is wide and short and can be narrowed a little to fit a gap. Among the
 * places that keep clear of the seat the one that covers the least wins,
 * ranked: the card's own title and state line (never covered while a place
 * avoids them), then the controls a person can press (the tab row's and the
 * column headers' buttons, the card's own buttons, state button and stage
 * chips: a place covering fewer wins), then
 * the board's own chrome (the tab row's text), then a neighbouring card's
 * controls, then column headers' text and other cards' titles, then the rest
 * of the neighbouring cards' text, then the compact arrangement (the stacked
 * one wins a tie), then the marks; a tie goes to the earlier candidate. So the
 * compact arrangement is used whenever the stacked one cannot avoid what the
 * compact one can. Each place is offered at several offsets along the card (the
 * places above and below it, beside it and over it), a few pixels apart, so a
 * band between two controls is found where one stands. Header text or a
 * neighbouring card's text is covered only when no place avoids them all; a
 * control never is, unless no place avoids every control, when the place that
 * covers the fewest wins. Before that is accepted, or the card is scrolled, the
 * compact bubble is also tried at the exact width of the gaps the controls
 * above the card leave (see `spendGaps`). A place that leaves a line of the card's own text
 * cut at its edge is widened or lowered to take the whole line. The geometry
 * is pure so a test can drive it with boxes; the page supplies the text and
 * control boxes it measured.
 */

export interface Box { left: number; top: number; right: number; bottom: number }
export interface SpendPlacementInput {
  viewport: { width: number; height: number };
  card: Box;
  anchor: Box;
  /** The board's box: a bubble stays inside it. Absent, the window is the board. */
  bounds?: Box;
  /** Boxes a bubble never reaches into (the seat pane). */
  avoid?: readonly Box[];
  /** Whether the bubble has a compact arrangement to offer when its normal one is taller than the room. */
  compactable?: boolean;
  /** Gaps above the card, from `spendGaps`: the compact bubble is offered at exactly their width too. */
  gaps?: readonly SpendGap[];
}
/** A gap between controls above the card, held from the card's left edge so it moves with the card. */
export interface SpendGap { left: number; width: number }
/** A place's name: «over» is the first choice, the others say how they differ; a compact place ends in «-compact». */
export type SpendKind = string;
/** `maxWidth` is what the bubble is asked to take; `width` and `height` are what it measured at that. */
export interface SpendCandidate { kind: SpendKind; left: number; top: number; width: number; height: number; maxWidth: number }

const EDGE = 8;
const GAP = 8;
/** Narrower than this the lines wrap into a tall column; the candidate is not offered. */
const MIN_WIDTH = 220;
const MAX_WIDTH = 320;
/** The compact arrangement sets the providers side by side: twice the room of one column. */
const COMPACT_MAX_WIDTH = 2 * MAX_WIDTH;
/** A compact bubble can be narrower, each provider's column wrapping a little more, so that it fits between two controls it would otherwise cover; the widths it is offered at, widest first. */
const COMPACT_LADDER = [2 * MIN_WIDTH, 420, 400, 380, 360] as const;
const COMPACT_MIN_WIDTH = COMPACT_LADDER[COMPACT_LADDER.length - 1];
/** A slide along the card moves the place by this many pixels at a time, and the least of the card its bubble keeps under it. */
const SWEEP_PX = 8;
const TOUCH = 5 * EDGE;
/** What a compact place's name ends in. */
export const COMPACT_SUFFIX = "-compact";
/** What the name of a place fitted to a gap begins with. */
const GAP_PREFIX = "above-gap-";
export const inGap = (kind: SpendKind) => kind.startsWith(GAP_PREFIX);

/** Area of the overlap of two boxes. */
export function overlapArea(a: Box, b: Box): number {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return width > 0.5 && height > 0.5 ? width * height : 0;
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, Math.max(low, high)));
const boxOf = (c: SpendCandidate): Box => ({ left: c.left, top: c.top, right: c.left + c.width, bottom: c.top + c.height });

/**
 * The board's area the bubble is clamped to: what is left of it once the boxes
 * it must stay out of (the seat) are taken away. A box wholly above the marks
 * moves the top edge down to its bottom, one wholly below moves the bottom edge
 * up, and one wholly beside them moves the side edge in.
 */
export function clearOf(board: Box, anchor: Box, avoid: readonly Box[] = []): Box {
  const area = { ...board };
  for (const box of avoid) {
    if (box.bottom <= anchor.top + 1) area.top = Math.max(area.top, box.bottom);
    else if (box.top >= anchor.bottom - 1) area.bottom = Math.min(area.bottom, box.top);
    else if (box.right <= anchor.left + 1) area.left = Math.max(area.left, box.right);
    else if (box.left >= anchor.right - 1) area.right = Math.min(area.right, box.left);
  }
  return area;
}

/**
 * The places to try, best-looking first: over the card under the marks, then
 * over it at its top or bottom edge and wider than the card, then to its
 * right, to its left, below it and above it. `sizeAt` answers how big the
 * bubble is at a given width, since a narrower bubble wraps more, in its
 * normal or its compact arrangement. A place is offered only inside the board
 * area the seat leaves. The stacked places come first and the compact ones
 * (when the bubble has them) after, so a tie goes to the stacked arrangement;
 * when the bubble is too tall for the area at every stacked place only the
 * compact ones are offered, and when even they are too tall the places stay out
 * of the seat and run past the board's edge farthest from it.
 */
export function spendCandidates(input: SpendPlacementInput, measure: (maxWidth: number, compact?: boolean) => { width: number; height: number }): SpendCandidate[] {
  const { viewport, card, anchor } = input;
  /* The same width is asked for by several places: the bubble is measured once for each. */
  const sizes = new Map<string, { width: number; height: number }>();
  const sizeAt = (maxWidth: number, compact = false) => {
    const key = `${compact ? 1 : 0}:${maxWidth}`;
    let size = sizes.get(key);
    if (!size) { size = measure(maxWidth, compact); sizes.set(key, size); }
    return size;
  };
  const board: Box = {
    left: Math.max(EDGE, input.bounds?.left ?? EDGE), top: Math.max(EDGE, input.bounds?.top ?? EDGE),
    right: Math.min(viewport.width - EDGE, input.bounds?.right ?? Infinity), bottom: Math.min(viewport.height - EDGE, input.bounds?.bottom ?? Infinity),
  };
  const area = clearOf(board, anchor, input.avoid);
  const room = area.bottom - area.top;
  /** A seat below the marks: a too-tall bubble then ends at the room's bottom edge instead of starting at its top. */
  const fromBottom = area.top <= board.top + 0.5 && area.bottom < board.bottom - 0.5;
  const make = (compact: boolean): SpendCandidate[] => {
    const out: SpendCandidate[] = [];
    const suffix = compact ? COMPACT_SUFFIX : "";
    const minWidth = compact ? COMPACT_MIN_WIDTH : MIN_WIDTH;
    const maxWidth = compact ? COMPACT_MAX_WIDTH : MAX_WIDTH;
    /** `anchorRight` places the bubble's right edge at `left` instead of its left edge; `above` its bottom edge at `top`. */
    const named = new Set<string>();
    const place = (kind: SpendKind, left: number, top: number, wanted: number, anchorRight = false, above = false) => {
      const { width, height } = sizeAt(wanted, compact);
      const x = anchorRight ? left - width : left;
      const y = above ? top - height : top;
      const tooTall = height > room + 0.5;
      /* The same place at another width is a place of its own. */
      const name = named.has(kind) ? `${kind}~${Math.round(wanted)}` : kind;
      named.add(name);
      out.push({
        kind: `${name}${suffix}`,
        left: clamp(x, area.left, area.right - width),
        /* Too tall for the room, it keeps to the seat's side of the room and runs past the board's own edge. */
        top: tooTall ? (fromBottom ? area.bottom - height : area.top) : clamp(y, area.top, area.bottom - height),
        width, height, maxWidth: wanted,
      });
    };
    const inner = card.right - card.left - 2 * EDGE;
    /** The widths a compact bubble is offered at, widest first. */
    const ladder = compact ? COMPACT_LADDER.filter(w => w < Math.min(maxWidth, area.right - area.left)) : [];
    const widths = [...new Set([Math.min(maxWidth, inner), Math.min(maxWidth, area.right - area.left), ...ladder].filter(w => w >= minWidth))];
    for (const width of widths) {
      /* A bubble wider than the card reaches over its gutter, and over what is beyond it. */
      const wide = width > inner + 0.5;
      for (const align of ["left", "right"] as const) {
        if (align === "right" && Math.abs(width - inner) < 1) continue;
        const kind = (name: string) => !wide && align === "left" && name === "marks" ? "over" : `over-${name}${wide ? "-wide" : ""}${align === "right" ? "-right" : ""}`;
        const x = align === "left" ? card.left + EDGE : card.right - EDGE;
        place(kind("marks"), x, anchor.bottom + GAP, width, align === "right");
        place(kind("top"), x, card.top, width, align === "right");
        place(kind("bottom"), x, card.bottom, width, align === "right", true);
      }
    }
    const right = area.right - card.right;
    const left = card.left - area.left;
    /** The positions of a slide from `from` to `to`, a few pixels apart: a gap between two controls can be as narrow as the bubble. */
    const along = (from: number, to: number) => {
      const steps = Math.max(1, Math.ceil((to - from) / SWEEP_PX));
      return Array.from({ length: steps + 1 }, (_, step) => from + ((to - from) * step) / steps);
    };
    /** The widths one place is offered at: the room it has, then the ladder's. */
    const widthsIn = (space: number) => [...new Set([Math.min(maxWidth, space), ...ladder.filter(w => w < space)])].filter(w => w >= minWidth);
    for (const w of widthsIn(right)) place("right", card.right, anchor.top, w);
    for (const w of widthsIn(left)) place("left", card.left, anchor.top, w, true);
    const wide = Math.min(maxWidth, area.right - area.left);
    for (const w of wide >= minWidth || !compact ? widthsIn(wide).length ? widthsIn(wide) : [wide] : []) {
      place("above", card.right, card.top, w, true, true);
      place("below", card.left, card.bottom, w);
      /* The place above the card, slid along it: the bubble still touches the card, and what it covers changes with where it stands. */
      const { width } = sizeAt(w, compact);
      along(card.left - width + TOUCH, card.right - TOUCH).forEach((x, step) => place(`above-at-${step}`, x, card.top, w, false, true));
      /* The same below the card. */
      along(card.left - width + TOUCH, card.right - TOUCH).forEach((x, step) => place(`below-at-${step}`, x, card.bottom, w));
    }
    /* Above the card, as wide as a gap the controls there leave. */
    if (compact) for (const gap of input.gaps ?? []) place(`${GAP_PREFIX}${gap.left}`, card.left + gap.left, card.top, gap.width, false, true);
    /* Beside the card, slid down it: between two rows of the neighbouring column's controls there is room a fixed place misses. */
    for (const [name, space, edge, anchorRight] of [["right", right, card.right, false], ["left", left, card.left, true]] as const) {
      for (const w of widthsIn(space)) {
        const { height } = sizeAt(w, compact);
        along(card.top - height + TOUCH, card.bottom - TOUCH).forEach((y, step) => place(`${name}-at-${step}`, edge, y, w, anchorRight));
      }
    }
    /* Over the card, slid down it: between its own rows of text and controls. */
    const body = widths[0];
    if (body !== undefined) {
      const { height } = sizeAt(body, compact);
      const name = body > card.right - card.left - 2 * EDGE + 0.5 ? "over-wide-at" : "over-at";
      if (height < card.bottom - card.top) along(card.top, card.bottom - height).forEach((y, step) => place(`${name}-${step}`, card.left + EDGE, y, body));
    }
    return out;
  };
  /** A place is kept when it stands whole inside the area and clear of every box to avoid. */
  const clear = (c: SpendCandidate) => c.height <= room + 0.5 && (input.avoid ?? []).every(box => overlapArea(boxOf(c), box) === 0);
  const normal = make(false);
  const fits = normal.filter(clear);
  const compact = input.compactable ? make(true) : [];
  const compactFits = compact.filter(clear);
  /* The stacked places come first, so a tie goes to them; a compact one is chosen only for covering less. */
  if (fits.length || compactFits.length) return [...fits, ...compactFits];
  /* Nothing fits whole: keep out of the seat all the same, and run past the board's far edge. */
  const rest = [...compact, ...normal].filter(c => (input.avoid ?? []).every(box => overlapArea(boxOf(c), box) === 0));
  return rest.length ? rest : [...compact, ...normal];
}

/**
 * The gaps above the card that `obstacles` leave free, for each height the
 * compact places measured. The widths of COMPACT_LADDER step over a gap that is
 * a few pixels narrower than one of them and still wide enough for the rows, so
 * a caller that found no clean place offers the bubble at these widths too.
 */
export function spendGaps(candidates: readonly SpendCandidate[], obstacles: readonly Box[], frame: SpendFrame): SpendGap[] {
  const { card, area } = frame;
  const heights = new Set(candidates.filter(c => c.kind.endsWith(COMPACT_SUFFIX)).map(c => c.height));
  const gaps = new Map<string, SpendGap>();
  for (const height of [...heights].sort((a, b) => a - b)) {
    const top = clamp(card.top - height, area.top, area.bottom - height);
    const band = { left: area.left, top, right: area.right, bottom: top + height };
    const blocking = obstacles.filter(box => overlapArea(band, box) > 0).sort((a, b) => a.left - b.left);
    let from = area.left;
    for (const until of [...blocking, { left: area.right, right: area.right }]) {
      const left = Math.ceil(from - card.left);
      const width = Math.floor(until.left - card.left) - left;
      const touches = left < card.right - card.left - TOUCH && left + width > TOUCH;
      if (touches && width >= COMPACT_MIN_WIDTH && width <= COMPACT_MAX_WIDTH) gaps.set(`${left}:${width}`, { left, width });
      from = Math.max(from, until.right);
    }
  }
  return [...gaps.values()];
}

export interface WindowText {
  /** Text of the card itself. */
  own: readonly Box[];
  /** The card's own title: covering it is the last thing a place should do. */
  ownTitle?: readonly Box[];
  /** The words of the card's state line, which rank with its title. */
  ownState?: readonly Box[];
  /** Boxes a place must not touch (the seat): one that does loses to any that does not. */
  keepOut?: readonly Box[];
  /** The board's chrome outside the cards and its column headers (the tab row that jumps between columns): ranks before the headers. */
  chrome?: readonly Box[];
  /** Other cards' titles and column headers: these must stay readable. */
  foreign?: readonly Box[];
  /** The rest of the neighbouring cards' text. */
  neighbours?: readonly Box[];
  /** The controls a person can press that a place must not cover while another place exists: the tab row's buttons and the card's own buttons, state button and stage chips. A place covering one loses to any that covers none, and to any that covers fewer, whatever it covers of the headers. */
  controls?: readonly Box[];
  /** The buttons of the column headers: given up only after the board's other controls are clear, and before the chrome's text. */
  headerControls?: readonly Box[];
  /** The controls of the neighbouring cards: they rank right after the board's chrome. */
  neighbourControls?: readonly Box[];
  /** The marks the bubble belongs to. */
  anchor?: Box;
}
/** The card and the board's box, which a place widened to take a cut line stays inside. */
export interface SpendFrame {
  card: Box;
  /** What is left of the board outside the seat: a place stays inside it. */
  area: Box;
}

const within = (inner: Box, outer: Box) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;

/** Text the box cuts: some of it is under the box and some is not. */
export function cutBy(box: Box, text: readonly Box[]): Box[] {
  return text.filter(rect => overlapArea(box, rect) > 0 && !within(rect, box));
}

/**
 * A place that cuts a line of the card's own text at its edge leaves a
 * fragment of that line. Widen the bubble to the line's end, or lower it to
 * the line's bottom, until no line is cut; a line cut at the top moves the
 * bubble below it. The bubble stays inside the board.
 */
export function settleSpendPlacement(candidate: SpendCandidate, text: readonly Box[], frame: SpendFrame): SpendCandidate {
  let { left, top, width, height } = candidate;
  const { card } = frame;
  for (let pass = 0; pass < 6; pass += 1) {
    const { area } = frame;
    const box = { left, top, right: left + width, bottom: top + height };
    const cut = cutBy(box, text);
    if (!cut.length) break;
    let right = box.right;
    let bottom = box.bottom;
    let nextLeft = left;
    let nextTop = top;
    for (const rect of cut) {
      if (rect.top < box.top - 0.5) nextTop = Math.max(nextTop, rect.bottom + 1);
      else bottom = Math.max(bottom, rect.bottom + 1);
      if (rect.right > box.right + 0.5) right = Math.max(right, Math.min(rect.right + 1, Math.max(card.right - 2, box.right)));
      if (rect.left < box.left - 0.5) nextLeft = Math.min(nextLeft, Math.max(rect.left - 1, Math.min(card.left + 2, box.left)));
    }
    if (nextTop > top) { bottom += nextTop - top; top = nextTop; }
    right = Math.min(right, area.right);
    left = Math.max(nextLeft, area.left);
    width = Math.max(width, right - left);
    height = Math.max(height, bottom - top);
    if (top + height > area.bottom) { top = Math.max(area.top, area.bottom - height); height = Math.min(height, area.bottom - top); }
  }
  return { ...candidate, left, top, width, height };
}

/**
 * The candidate that covers the least, a tie going to the earlier one. Any
 * overlap with the seat loses to every place with none, however small, then
 * any overlap with the card's own title and state line, then the number of
 * controls covered (the tab row's and the card's own), then the column headers' buttons covered, then the board's chrome (the tab row's text), then a place farther
 * than NEAR_MARKS_PX from the marks (a nearer one that costs only a neighbour's controls or text wins), then a neighbouring card's
 * controls, then other cards' titles and column headers, then the rest of the
 * neighbouring cards' text, then the compact arrangement (a tie goes to the
 * stacked one), then the marks; the card's own other text,
 * which the reader is already looking at, only breaks a tie between places
 * that cover none of the others. With a frame a place first takes the whole
 * of any line of the card's text it would cut.
 */
export function chooseSpendPlacement(candidates: SpendCandidate[], text: WindowText, frame?: SpendFrame): SpendCandidate | null {
  return rankSpendPlacement(candidates, text, frame)?.candidate ?? null;
}

/** How far from the marks a place may open and still count as «at» them: a farther one loses to any nearer place that costs only neighbouring cards' controls or text. */
export const NEAR_MARKS_PX = 120;

/** What a place covers, as the ranks read it: the seat, the card's title and state line, controls, header buttons, the tab row's text, how far from the marks, a neighbour's controls, headers' text, neighbours' text, the compact flag, the marks, the card's own text. */
export type SpendScore = number[];
/** The ranks that hold what must stay clear: the seat, the card's title and state words, controls, column headers' buttons and the tab row's text. */
const FORBIDDEN_RANKS = 5;
/** Whether a place covers nothing that must stay clear. */
export const coversNothingForbidden = (score: SpendScore) => score.slice(0, FORBIDDEN_RANKS).every(value => value === 0);

/** The distance between a place and the marks: zero when they touch or overlap. */
export function distanceFrom(box: Box, anchor: Box): number {
  const dx = Math.max(0, box.left - anchor.right, anchor.left - box.right);
  const dy = Math.max(0, box.top - anchor.bottom, anchor.top - box.bottom);
  return Math.hypot(dx, dy);
}

/** The winning place with its score, so a caller can tell a clean place from one that still covers a control. */
export function rankSpendPlacement(candidates: SpendCandidate[], text: WindowText, frame?: SpendFrame): { candidate: SpendCandidate; score: SpendScore } | null {
  const ranker = spendRanker(candidates, text, frame);
  ranker.run();
  return ranker.best();
}

/** A ranking that can stop and go on: `run` scores places in order until the clock passes `until` and answers whether every place is scored. Run to the end, it chooses what `rankSpendPlacement` chooses. */
export type SpendRanker = { run(until?: number): boolean; best(): { candidate: SpendCandidate; score: SpendScore } | null };

export function spendRanker(candidates: SpendCandidate[], text: WindowText, frame?: SpendFrame): SpendRanker {
  let best: SpendCandidate | null = null;
  let bestScore: number[] = [];
  let next = 0;
  const cuttable = [...text.own, ...(text.ownTitle ?? []), ...(text.ownState ?? [])];
  /* Two places that clamp to the same box are one place: the earlier is scored and the later is skipped. Both keep their names, which a scroll looks the choice up by. */
  const boxes = new Set<string>();
  const score = (raw: SpendCandidate) => {
    const key = `${Math.round(raw.left)}:${Math.round(raw.top)}:${Math.round(raw.width)}:${Math.round(raw.height)}`;
    if (boxes.has(key)) return;
    boxes.add(key);
    const candidate = frame ? settleSpendPlacement(raw, cuttable, frame) : raw;
    const box = boxOf(candidate);
    const covered = (boxes: readonly Box[] = []) => boxes.reduce((sum, other) => sum + overlapArea(box, other), 0);
    const touched = (boxes: readonly Box[] = []) => boxes.filter(other => overlapArea(box, other) > 0).length;
    /* Each rank is read only when the ranks before it tie with the best place so far: most places lose at the first. */
    const ranks: (() => number)[] = [
      () => (covered(text.keepOut) > 0 ? 1 : 0), () => (covered(text.ownTitle) + covered(text.ownState) > 0 ? 1 : 0), () => touched(text.controls), () => touched(text.headerControls), () => covered(text.chrome),
      () => (text.anchor && distanceFrom(box, text.anchor) > NEAR_MARKS_PX ? 1 : 0),
      () => touched(text.neighbourControls), () => covered(text.foreign), () => covered(text.neighbours), () => (candidate.kind.endsWith(COMPACT_SUFFIX) ? 1 : 0),
      () => (text.anchor ? overlapArea(box, text.anchor) : 0), () => covered(text.own),
    ];
    const score: number[] = [];
    let beats = !best;
    for (let at = 0; at < ranks.length; at += 1) {
      const value = ranks[at]!();
      score.push(value);
      if (best) {
        if (value > bestScore[at]!) break;
        if (value < bestScore[at]!) { beats = true; for (let rest = at + 1; rest < ranks.length; rest += 1) score.push(ranks[rest]!()); break; }
      }
      if (at === ranks.length - 1 && !best) beats = true;
    }
    if (beats) { best = candidate; bestScore = score; }
  };
  return {
    run(until = Infinity) {
      /* The clock is read every few places: one place costs a fraction of a millisecond. */
      while (next < candidates.length) {
        score(candidates[next]!);
        next += 1;
        if (next % 8 === 0 && performance.now() >= until) break;
      }
      return next >= candidates.length;
    },
    best: () => (best ? { candidate: best, score: bestScore } : null),
  };
}

/** The part of `rect` that no scrolling or clipping ancestor of `from` hides; null when none of it shows. */
export function shownPart(from: Element, rect: DOMRect, clips: Map<Element, Box | null>): Box | null {
  let box: Box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  for (let el: Element | null = from; el && el !== document.documentElement; el = el.parentElement) {
    let clip = clips.get(el);
    if (clip === undefined) {
      const style = getComputedStyle(el);
      const cuts = (value: string) => value !== "visible";
      if (cuts(style.overflowX) || cuts(style.overflowY)) {
        const bounds = el.getBoundingClientRect();
        clip = { left: cuts(style.overflowX) ? bounds.left : -Infinity, right: cuts(style.overflowX) ? bounds.right : Infinity,
          top: cuts(style.overflowY) ? bounds.top : -Infinity, bottom: cuts(style.overflowY) ? bounds.bottom : Infinity };
      } else clip = null;
      clips.set(el, clip);
    }
    if (clip) box = { left: Math.max(box.left, clip.left), right: Math.min(box.right, clip.right), top: Math.max(box.top, clip.top), bottom: Math.min(box.bottom, clip.bottom) };
    if (box.right - box.left <= 0.5 || box.bottom - box.top <= 0.5) return null;
  }
  return box;
}

/** What a person can press. The card itself is inert (its pointer events belong to its own buttons), so it is not listed. */
const CONTROLS = "button, a[href], input, select, textarea, summary, [role=button], [role=tab], [role=menuitem], [contenteditable=true], [data-card-state-dot]";

/**
 * What the browser may skip rendering (`content-visibility: auto`): the board's cards and the feed's entries. A skipped
 * one stands outside the window, and its own box says so cheaply; a geometry read inside it, or even `checkVisibility`
 * on an element inside it, makes Chromium lay it out or recompute its styles first.
 */
const SKIPPABLE = "[data-kanban-card], .feed-cv";

/**
 * Whether what `el` holds can show, so its geometry is worth reading. The body of a closed `<details>` is
 * `content-visibility: hidden` and a skipped `content-visibility: auto` subtree is not rendered either: a geometry read
 * inside either, and even a computed style, makes Chromium lay that subtree out first (the arguments of one collapsed
 * tool call in the seat's feed cost 50 ms), so both are passed over unread, the closed `<details>` recognised from the
 * document alone. Under `display: none` there is nothing to lay out and a read answers empty at no cost, and an element
 * with no box of its own (`display: contents`) still has its children's: both are read.
 */
const rendered = (el: Element): boolean => {
  if (el.checkVisibility?.({ contentVisibilityAuto: true }) !== false) return true;
  /* Shown but for `content-visibility: auto`: skipped. */
  if (el.checkVisibility()) return false;
  const shut = el.closest("details:not([open])");
  return !shut || el.closest("summary")?.parentElement === shut;
};

/** The window's text and control boxes, by what they belong to (see `windowTextScanner`). */
export type WindowTextBoxes = { own: Box[]; ownTitle: Box[]; ownState: Box[]; chrome: Box[]; foreign: Box[]; neighbours: Box[]; controls: Box[]; headerControls: Box[]; neighbourControls: Box[] };
type TextGroup = "ownTitle" | "ownState" | "foreign" | "chrome" | "own" | "neighbours";
type ControlGroup = "controls" | "headerControls" | "neighbourControls";

/**
 * A reader of the window's text boxes, split into the card's own title, the words of its state line, text outside the cards that is not a column header (the tab row, the sidebar), every other card's title with the column headers, the card's own other text, and the neighbouring cards' other text, as many nodes as `limit`; and the boxes of the controls a person can press, apart from the marks (`trigger`) and the seat: the neighbouring cards' controls on their own, the column headers' controls on their own, and every other control (the tab row's, the card's own) together.
 * Which nodes there are and what each belongs to is read once, by `scan`; each `read` reads only where they stand now,
 * so the scroller search pays for the document's structure once and for the geometry at each of its steps.
 * `scan(until)` walks the document's structure until the clock passes `until` and answers whether the walk is done; the
 * next call goes on where it stopped. On a busy page the whole walk took up to 50 ms, so a popover's first task held the
 * page as long as any; walked in slices, no task of it does. A walk whose place was taken out of the document between two
 * calls starts again (twice at most, and then keeps what it found). The walk also scans each card or feed entry that
 * shows, so the first `read` measures geometry only.
 * Only what can show is measured: a card or a feed entry (SKIPPABLE) whose box no clipping ancestor lets into the window
 * is skipped whole, before anything inside it is asked. On a board of a hundred cards, reading every card's text laid
 * out what the browser had skipped: hundreds of milliseconds for each opening, and seconds when the scroller search
 * read the window a few dozen times.
 */
export type WindowTextScanner = { scan(until?: number): boolean; read(): WindowTextBoxes };

/** How many nodes the walk takes between two looks at the clock: one node costs well under a microsecond. */
const NODES_PER_CLOCK = 64;
/** How often a walk whose place left the document starts again before it keeps what it found. */
const WALK_RESTARTS = 2;

export function windowTextScanner(card: Element, skip: Element, limit = 8000, trigger?: Element): WindowTextScanner {
  type Scanned = { texts: { node: Text; parent: Element; group?: TextGroup }[]; pressable: { el: Element; group?: ControlGroup }[]; roots: Element[] };
  let budget = limit;
  const pressable = (el: Element) => el.matches(CONTROLS) && !trigger?.contains(el) && !el.closest("[data-kanban-seat]");
  /* A walk over the text and controls directly under `top`, with the skippable elements inside it set aside unread: each is scanned when it first shows. */
  const walk = (top: Element) => {
    const found: Scanned = { texts: [], pressable: [], roots: [] };
    const walker = document.createTreeWalker(top, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType !== Node.ELEMENT_NODE) return NodeFilter.FILTER_ACCEPT;
        const el = node as Element;
        if (el === skip || el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "TEMPLATE") return NodeFilter.FILTER_REJECT;
        if (el.matches(SKIPPABLE)) { found.roots.push(el); return NodeFilter.FILTER_REJECT; }
        if (pressable(el)) found.pressable.push({ el });
        return NodeFilter.FILTER_SKIP;
      },
    });
    let finished = false;
    return {
      found,
      /** Whether the walk has left the document: the node it stands on was removed since the last step. */
      lost: () => walker.currentNode !== top && !walker.currentNode.isConnected,
      step(until: number) {
        if (finished) return true;
        let taken = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          /* The text cap stops the text, not the controls: an icon button carries none. */
          if (budget > 0) {
            budget -= 1;
            const parent = node.parentElement;
            if (parent && node.nodeValue?.trim()) found.texts.push({ node: node as Text, parent });
          }
          taken += 1;
          if (taken % NODES_PER_CLOCK === 0 && performance.now() >= until) return false;
        }
        finished = true;
        return true;
      },
    };
  };
  /* The scan of a root starts at the root itself: its own controls and its children. */
  const scanRoot = (root: Element): Scanned => {
    const scanning = walk(root);
    scanning.step(Infinity);
    if (pressable(root)) scanning.found.pressable.unshift({ el: root });
    return scanning.found;
  };
  let outside = walk(document.body);
  let restarts = 0;
  const inside = new Map<Element, Scanned>();
  /* The cards and feed entries that show, waiting to be scanned once the document's walk is done. */
  let shown: Element[] | null = null;
  /** What a text belongs to, read once: the card's own title, its state words, a header or another card's title, the chrome outside the cards, the card's other text, a neighbour's. */
  const textGroup = (node: Text, parent: Element): TextGroup => {
    const owner = parent.closest("[data-kanban-card]");
    const mine = card.contains(node);
    return mine && parent.closest(".title, h3") ? "ownTitle" : mine && parent.closest(".card-state-words") ? "ownState"
      : parent.closest(".col-head, .title, h3") ? "foreign" : !owner ? "chrome" : mine ? "own" : "neighbours";
  };
  const controlGroup = (el: Element): ControlGroup => {
    const owner = el.closest("[data-kanban-card]");
    return owner && !card.contains(owner) ? "neighbourControls" : !owner && el.closest(".col-head") ? "headerControls" : "controls";
  };
  /** Whether a skippable element shows none of itself in the window, read from its own box. The card the bubble belongs to always shows. */
  const away = (root: Element, clips: Map<Element, Box | null>) => {
    if (root === card || root.contains(card)) return false;
    const rect = root.getBoundingClientRect();
    return rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight || !shownPart(root, rect, clips);
  };
  const scan = (until = Infinity): boolean => {
    if (!shown) {
      if (outside.lost() && restarts < WALK_RESTARTS) {
        restarts += 1;
        budget = limit;
        outside = walk(document.body);
      }
      if (!outside.step(until)) return false;
      shown = [...outside.found.roots];
    }
    /* Each card or feed entry that shows is scanned here, one at a time, with the ones that show inside it; the rest wait for a read that finds them shown. */
    const clips = new Map<Element, Box | null>();
    while (shown.length) {
      const root = shown.shift()!;
      if (!root.isConnected || inside.has(root) || away(root, clips)) continue;
      const within = scanRoot(root);
      inside.set(root, within);
      shown.push(...within.roots);
      /* At least one per call, so a call past its clock still goes on. */
      if (shown.length && performance.now() >= until) return false;
    }
    return true;
  };
  const read = () => {
    scan();
    const out: WindowTextBoxes = { own: [], ownTitle: [], ownState: [], chrome: [], foreign: [], neighbours: [], controls: [], headerControls: [], neighbourControls: [] };
    const clips = new Map<Element, Box | null>();
    const shows = new Map<Element, boolean>();
    const range = document.createRange();
    const measure = (found: Scanned) => {
      for (const text of found.texts) {
        const { node, parent } = text;
        if (!node.isConnected) continue;
        let renders = shows.get(parent);
        if (renders === undefined) { renders = rendered(parent); shows.set(parent, renders); }
        if (!renders) continue;
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          if (rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight) {
            const shown = shownPart(parent, rect, clips);
            if (shown) out[text.group ??= textGroup(node, parent)].push(shown);
          }
        }
      }
      for (const control of found.pressable) {
        const { el } = control;
        if (!el.isConnected || !rendered(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight) continue;
        if (getComputedStyle(el).visibility === "hidden") continue;
        const shown = shownPart(el, rect, clips);
        if (shown) out[control.group ??= controlGroup(el)].push(shown);
      }
      /* A skippable element inside is read only when its own box shows, so nothing inside a skipped one is asked. */
      for (const root of found.roots) {
        if (!root.isConnected || away(root, clips)) continue;
        let within = inside.get(root);
        if (!within) { within = scanRoot(root); inside.set(root, within); }
        measure(within);
      }
    };
    measure(outside.found);
    range.detach();
    return out;
  };
  return { scan, read };
}

/** How far, and in what steps, the card's scrollers are tried when no place avoids everything that must stay clear: far enough to lift the card clear of the band the popover needs, a little the other way. */
export const SCROLL_TRY_PX = 480;
export const SCROLL_BACK_PX = 64;
export const SCROLL_STEP_PX = 32;

/** The offsets a scroller is tried at, the smallest first and the way that moves the card up before the way that moves it down. */
export function scrollOffsets(range = SCROLL_TRY_PX, step = SCROLL_STEP_PX, back = SCROLL_BACK_PX): number[] {
  const out: number[] = [];
  for (let at = step; at <= range; at += step) {
    out.push(at);
    if (at <= back) out.push(-at);
  }
  return out;
}

/** The card's ancestors that scroll vertically, the nearest first, ending with the page. */
export function scrollersOf(card: Element): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let el = card.parentElement; el; el = el.parentElement) {
    if (el === document.body || el === document.documentElement) break;
    const style = getComputedStyle(el);
    if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1) out.push(el);
  }
  const page = document.scrollingElement;
  if (page instanceof HTMLElement && page.scrollHeight > page.clientHeight + 1) out.push(page);
  return out;
}
