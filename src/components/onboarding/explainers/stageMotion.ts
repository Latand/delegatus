import { TONE_STROKE, type Box, type Item, type Morph, type Pt, type Scene, type Tone } from "./scene";

/*
 * The movement of a slide (design §4.5–§4.9), laid over its final picture with
 * the Web Animations API over transforms, opacity, clip-path and
 * stroke-dashoffset. Inside an item an element can appear (`data-xp-at`) or
 * leave (`data-xp-until`) at a time, type its text (`data-xp-type-at`) or run
 * an effect (`data-xp-fx`). A solid line draws from its source with a dot
 * riding its tip; a dashed link fades in under its dot; a pulse runs a dot
 * along any drawn path. An unfolding box changes by clipping, so no word sits
 * inside a scaling transform in a final picture.
 */

const EASE = "cubic-bezier(0.2, 0, 0, 1)";
const SOFT = "cubic-bezier(0.4, 0, 0.2, 1)";

/** A dot (6 px, glowing) riding a path from `at` for `dur`, resting at its end and fading. */
function ride(dots: HTMLElement, d: string, at: number, dur: number, tone: Tone, reverse = false): Animation[] {
  const dot = document.createElement("span");
  dot.className = "xp-dot";
  dot.style.cssText = `offset-path: path("${d}"); offset-rotate: 0deg; color: ${TONE_STROKE[tone]};`;
  dots.append(dot);
  const span = dur + 260;
  const go = dot.animate(
    [{ offsetDistance: reverse ? "100%" : "0%" }, { offsetDistance: reverse ? "0%" : "100%" }],
    { delay: at, duration: dur, easing: SOFT, fill: "both" },
  );
  const seen = dot.animate(
    [{ opacity: 0, offset: 0 }, { opacity: 1, offset: 60 / span }, { opacity: 1, offset: (dur + 60) / span }, { opacity: 0, offset: 1 }],
    { delay: at, duration: span, fill: "both" },
  );
  return [go, seen];
}

/** Keyframes that carry a box along a quadratic arc from `other` to its own place, opening by clipping (design §4.6). */
function morphFrames(own: Box, m: Morph): Keyframe[] {
  const apex = m.apex ?? 40;
  const tilts = m.tilts ?? [-3, -5, 2, 0];
  const [sx, sy] = [m.other.x, m.other.y];
  const [ex, ey] = [own.x, own.y];
  const mx = (sx + ex) / 2, my = (sy + ey) / 2;
  const len = Math.hypot(ex - sx, ey - sy) || 1;
  /* The apex sits on the upper side of the straight line between the two centres. */
  let nx = -(ey - sy) / len, ny = (ex - sx) / len;
  if (ny > 0) { nx = -nx; ny = -ny; }
  const cx = mx + nx * apex * 2, cy = my + ny * apex * 2;
  const tiltAt = (p: number) => {
    const stops = [0, 0.3, 0.6, 0.85, 1];
    const values = [0, ...tilts];
    const k = stops.findIndex((s) => s >= p);
    if (k <= 0) return values[0];
    const f = (p - stops[k - 1]) / (stops[k] - stops[k - 1]);
    return values[k - 1] + (values[k] - values[k - 1]) * f;
  };
  const frames: Keyframe[] = [];
  for (let k = 0; k <= 12; k++) {
    const p = k / 12;
    const u = 1 - p;
    const x = u * u * sx + 2 * u * p * cx + p * p * ex, y = u * u * sy + 2 * u * p * cy + p * p * ey;
    const w = m.other.w + (own.w - m.other.w) * p, h = m.other.h + (own.h - m.other.h) * p;
    const ix = Math.max(0, (own.w - w) / 2), iy = Math.max(0, (own.h - h) / 2);
    /* The second sheet shows 6 px below and to the right once the paper stands. */
    const e = p === 1 ? -8 : 0;
    frames.push({ offset: p, transform: `translate(${x - ex}px, ${y - ey}px) rotate(${tiltAt(p)}deg)`, clipPath: `inset(${iy}px ${ix + e}px ${iy + e}px ${ix}px round ${8 + 2 * p}px)` });
  }
  return m.back ? frames.reverse().map((frame, i, all) => ({ ...frame, offset: i / (all.length - 1) })) : frames;
}

/** The transform that puts an item at `from`, held by the same corner as when it stood there on the slide before. */
function shift(item: Item, from: Pt, was?: Item): string {
  const held = (anchor: Item["anchor"]) => (anchor === "left" ? 0 : anchor === "right" ? -100 : -50);
  const anchor = was ? held(was.anchor) - held(item.anchor) : 0;
  return `translate(${anchor ? `calc(${from[0] - item.x}px + ${anchor}%)` : `${from[0] - item.x}px`}, ${from[1] - item.y}px)`;
}

function fadeIn(node: Element, at: number, dur = 160) { return node.animate([{ opacity: 0 }, { opacity: 1 }], { delay: at, duration: dur, fill: "backwards" }); }
function fadeOut(node: Element, at: number, dur = 160) { return node.animate([{ opacity: 1 }, { opacity: 0 }], { delay: at, duration: dur, fill: "forwards" }); }

/** Effects inside an item: `kind:at[:more]`. */
function effects(node: HTMLElement, running: Animation[]) {
  for (const el of node.querySelectorAll<HTMLElement>("[data-xp-fx]")) {
    for (const spec of (el.dataset.xpFx ?? "").split(" ").filter(Boolean)) {
      const [kind, a, b, c] = spec.split(":");
      const at = Number(a);
      if (kind === "bob") {
        const n = Number(b || 2);
        for (let i = 0; i < n; i++) running.push(el.animate([{ transform: "none" }, { transform: "translateY(-4px)" }, { transform: "none" }], { delay: at + i * 220, duration: 200, easing: SOFT }));
      } else if (kind === "sweep") {
        const arc = el.querySelector<SVGGElement>(".xp-arc") ?? el;
        running.push(arc.animate([{ rotate: "0deg" }, { rotate: "360deg" }], { delay: at, duration: Number(b || 500), easing: SOFT }));
      } else if (kind === "hand") {
        running.push(el.animate([{ rotate: `${b}deg` }, { rotate: `${c}deg` }], { delay: at, duration: 600, easing: SOFT, fill: "backwards" }));
      } else if (kind === "ring") {
        running.push(el.animate([{ opacity: 0, transform: "scale(0.9)" }, { opacity: 1, transform: "scale(1.15)" }, { opacity: 0, transform: "scale(1.3)" }], { delay: at, duration: 300, iterations: 2 }));
      } else if (kind === "blink") {
        running.push(el.animate([{ opacity: 1 }, { opacity: 0.25 }, { opacity: 1 }], { delay: at, duration: 200 }));
      } else if (kind === "dim") {
        running.push(el.animate([{ opacity: 1 }, { opacity: 0.3, offset: 0.08 }, { opacity: 0.3, offset: 0.92 }, { opacity: 1 }], { delay: at, duration: Number(b) - at + 200 }));
      } else if (kind === "renew") {
        /* The same disc, a fresh agent: it dips and returns, visible before and after. */
        running.push(el.animate([{ opacity: 1, transform: "none" }, { opacity: 0.15, transform: "scale(0.85)", offset: 0.4 }, { opacity: 1, transform: "none" }], { delay: at, duration: 200, easing: EASE }));
      } else if (kind === "pop") {
        running.push(el.animate([{ transform: "scale(0.6)", opacity: 0 }, { transform: "none", opacity: 1 }], { delay: at, duration: 160, easing: EASE, fill: "backwards" }));
      } else if (kind === "blank") {
        running.push(el.animate([{ opacity: 1 }, { opacity: 0 }], { delay: at, duration: 200, fill: "forwards" }));
      } else if (kind === "halo") {
        running.push(el.animate([{ opacity: 0 }, { opacity: 1 }], { delay: at, duration: 300, fill: "backwards" }));
      }
    }
  }
}

/** Starts every movement of a slide, laid over what stood on the slide before it; resolves when all of them end. */
export function animateLayer(root: HTMLElement, scene: Scene, previous: Scene | null): Promise<unknown> {
  /* What stood at the end of the slide before: its own transients had already gone. */
  const before = new Map(previous?.items.filter((item) => item.until === undefined).map((item) => [item.id, item]) ?? []);
  const beforeArrows = new Set(previous?.arrows.filter((arrow) => arrow.until === undefined).map((arrow) => arrow.id) ?? []);
  const dots = root.querySelector<HTMLElement>("[data-xp-dots]");
  dots?.replaceChildren();
  const running: Animation[] = [];
  for (const item of scene.items) {
    const node = root.querySelector<HTMLElement>(`[data-xp-item="${CSS.escape(item.id)}"]`);
    if (!node) continue;
    const at = item.at ?? 0;
    const travel = item.travel ?? 600;
    const was = before.get(item.id);
    if (item.morph) {
      const m = item.morph;
      const own: Box = item.kind === "paper" ? { x: item.x, y: item.y, w: item.w, h: item.h } : { x: item.x, y: item.y, w: m.other.w, h: m.other.h };
      const mat = m.at ?? at, dur = m.dur ?? 950;
      const frames = morphFrames(own, m);
      running.push(node.animate(frames, { delay: mat, duration: dur, easing: SOFT, fill: m.back ? "both" : "backwards" }));
      /* An unfolding box is not there before its own start: the token it grows out of stands in its place. */
      if (!m.back && mat > 0) running.push(node.animate([{ opacity: 0 }, { opacity: 1 }], { delay: mat, duration: 1, fill: "backwards" }));
      const paper = node.querySelector<HTMLElement>(".xp-paper");
      const under = node.querySelector<HTMLElement>(".xp-paper-under");
      const skin = node.querySelector<HTMLElement>(".xp-paper-skin");
      const skinText = node.querySelector<HTMLElement>(".xp-paper-skin-text");
      const content = node.querySelector<HTMLElement>(".xp-paper-content");
      if (skin && skinText && content && paper && under) {
        skin.dataset.xpSkin = m.skin ?? "accent";
        skinText.textContent = m.skinText ?? "";
        const lines = [...content.querySelectorAll<HTMLElement>("[data-xp-line]")];
        if (!m.back) {
          /* The tint holds until the paper's lines are due: a blank white sheet would vanish on the light stage. */
          running.push(skin.animate([{ opacity: 1 }, { opacity: 1, offset: 0.5 }, { opacity: 0, offset: 0.8 }, { opacity: 0 }], { delay: mat, duration: dur, fill: "backwards" }));
          running.push(skinText.animate([{ opacity: 1 }, { opacity: 1, offset: 0.3 }, { opacity: 0, offset: 0.4 }, { opacity: 0 }], { delay: mat, duration: dur, fill: "backwards" }));
          running.push(under.animate([{ opacity: 0 }, { opacity: 0, offset: 0.6 }, { opacity: 1 }], { delay: mat, duration: dur, fill: "backwards" }));
          lines.forEach((el, i) => running.push(el.animate([{ opacity: 0 }, { opacity: 1 }], { delay: mat + dur * 0.7 + i * 60, duration: 220, fill: "backwards" })));
        } else {
          running.push(skin.animate([{ opacity: 0 }, { opacity: 1, offset: 0.3 }, { opacity: 1 }], { delay: mat, duration: dur, fill: "both" }));
          running.push(skinText.animate([{ opacity: 0 }, { opacity: 0, offset: 0.6 }, { opacity: 1, offset: 0.7 }, { opacity: 1 }], { delay: mat, duration: dur, fill: "both" }));
          running.push(under.animate([{ opacity: 1 }, { opacity: 0, offset: 0.3 }, { opacity: 0 }], { delay: mat, duration: dur, fill: "both" }));
          running.push(content.animate([{ opacity: 1 }, { opacity: 0, offset: 0.3 }, { opacity: 0 }], { delay: mat, duration: dur, fill: "both" }));
        }
      }
      if (item.until !== undefined) running.push(fadeOut(node, item.until, 120));
    } else if (item.iris) {
      const ir = item.iris;
      const frames = [{ clipPath: "circle(0% at 50% 50%)" }, { clipPath: "circle(75% at 50% 50%)" }];
      running.push(node.animate(ir.out ? frames.reverse() : frames, { delay: ir.at ?? at, duration: ir.dur ?? 300, easing: SOFT, fill: ir.out ? "forwards" : "backwards" }));
      if (item.from) running.push(node.animate([{ transform: `translate(${item.from[0] - item.x}px, ${item.from[1] - item.y}px)` }, { transform: "none" }], { delay: ir.at ?? at, duration: ir.dur ?? 300, easing: SOFT, fill: "backwards" }));
      if (item.until !== undefined && !ir.out) running.push(fadeOut(node, item.until, 120));
    } else if (item.until !== undefined) {
      const total = item.until + (item.cut ? 1 : 160);
      /* What stood on the slide before is there from the first frame, whenever its own movement starts. */
      const atOnce = was !== undefined || (at === 0 && item.enter === "none");
      running.push(node.animate([
        ...(atOnce ? [{ opacity: 1, offset: 0 }] : [{ opacity: 0, offset: 0 }, { opacity: 0, offset: at / total }, { opacity: 1, offset: Math.min(1, (at + (item.enter === "none" ? 1 : 120)) / total) }]),
        { opacity: 1, offset: item.until / total }, { opacity: 0, offset: 1 },
      ], { duration: total, fill: "both" }));
      if (item.path) running.push(...travelAlong(node, item, at, travel));
      else if (item.from) running.push(node.animate([{ transform: shift(item, item.from, was) }, { transform: "none" }], { delay: at, duration: travel, easing: EASE, fill: "both" }));
      else if (item.enter === "rise") running.push(node.animate([{ transform: "translateY(8px)" }, { transform: "none" }], { delay: at, duration: 200, easing: EASE, fill: "backwards" }));
      else if (item.enter === "pop") running.push(node.animate([{ transform: "scale(0.6)" }, { transform: "none" }], { delay: at, duration: 160, easing: EASE, fill: "backwards" }));
    } else if (!was) {
      const enter = item.enter ?? "rise";
      if (item.path) {
        running.push(fadeIn(node, at, 120));
        running.push(...travelAlong(node, item, at, travel));
      } else if (item.from) {
        running.push(fadeIn(node, at, 120));
        running.push(node.animate([{ transform: `translate(${item.from[0] - item.x}px, ${item.from[1] - item.y}px)` }, { transform: "none" }], { delay: at, duration: travel, easing: EASE, fill: "backwards" }));
      } else if (enter === "rise") {
        running.push(node.animate([{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { delay: at, duration: 200, easing: EASE, fill: "backwards" }));
      } else if (enter === "pop") {
        running.push(node.animate([{ opacity: 0, transform: "scale(0.6)" }, { opacity: 1, transform: "none" }], { delay: at, duration: 160, easing: EASE, fill: "backwards" }));
      } else if (enter === "fade" || at > 0) {
        running.push(fadeIn(node, at, 200));
      }
    } else if (was.x !== item.x || was.y !== item.y) {
      if (item.path) running.push(...travelAlong(node, { ...item, path: [[was.x, was.y], ...item.path.slice(1)] }, at, travel));
      else running.push(node.animate([{ transform: `translate(${was.x - item.x}px, ${was.y - item.y}px)` }, { transform: "none" }], { delay: at, duration: travel, easing: EASE, fill: "backwards" }));
    } else if (item.enter === "pop" && item.at !== undefined) {
      running.push(node.animate([{ opacity: 0.2, transform: "scale(0.85)" }, { opacity: 1, transform: "none" }], { delay: at, duration: 200, easing: EASE, fill: "backwards" }));
    }
    /* Inside the item: timed parts, typing and effects. */
    for (const el of node.querySelectorAll<HTMLElement>("[data-xp-at]")) running.push(fadeIn(el, Number(el.dataset.xpAt), 160));
    for (const el of node.querySelectorAll<HTMLElement>("[data-xp-until]")) running.push(fadeOut(el, Number(el.dataset.xpUntil), 160));
    for (const el of node.querySelectorAll<HTMLElement>("[data-xp-type-at]")) {
      const start = Number(el.dataset.xpTypeAt);
      el.querySelectorAll("[data-xp-ch]").forEach((ch, i) => running.push(ch.animate([{ opacity: 0 }, { opacity: 1 }], { delay: start + i * 35, duration: 1, fill: "backwards" })));
    }
    effects(node, running);
  }
  for (const arrow of scene.arrows) {
    const group = root.querySelector<SVGGElement>(`[data-xp-arrow="${CSS.escape(arrow.id)}"]`);
    if (!group) continue;
    const path = group.querySelector<SVGPathElement>("path:not([data-xp-head])")!;
    const heads = [...group.querySelectorAll<SVGElement>("[data-xp-head]")];
    const at = arrow.at ?? 0;
    const dur = arrow.dur ?? 400;
    /* A fading line goes from and to the tone it has on the stage, quiet or full. */
    if (arrow.enter === "fade") running.push(group.animate([{ opacity: 0, offset: 0 }], { delay: at, duration: 200, fill: "backwards" }));
    else if (!beforeArrows.has(arrow.id)) {
      if (arrow.dashed) {
        running.push(group.animate([{ opacity: 0 }, { opacity: 1 }], { delay: at, duration: dur, fill: "backwards" }));
      } else {
        const length = path.getTotalLength();
        running.push(path.animate([{ strokeDasharray: `${length} ${length}`, strokeDashoffset: length }, { strokeDasharray: `${length} ${length}`, strokeDashoffset: 0 }], { delay: at, duration: dur, easing: SOFT, fill: "backwards" }));
        for (const head of heads) running.push(fadeIn(head, at + dur * (arrow.head === "bar" ? 0.95 : 0.8), 80));
      }
      if (dots) running.push(...ride(dots, arrow.d, at, dur, arrow.tone ?? "accent"));
    }
    if (arrow.until !== undefined) running.push(group.animate([{ opacity: 0, offset: 1 }], { delay: arrow.until, duration: 300, fill: "forwards" }));
  }
  if (dots) for (const pulse of scene.pulses ?? []) running.push(...ride(dots, pulse.d, pulse.at, pulse.dur, pulse.tone ?? "accent", pulse.reverse));
  return Promise.allSettled(running.map((animation) => animation.finished));
}

/** An item following a drawn path point by point (a task row riding a curve). */
function travelAlong(node: HTMLElement, item: Item, at: number, travel: number): Animation[] {
  const pts = item.path!;
  const lengths = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]));
  const total = lengths.reduce((a, b) => a + b, 0) || 1;
  let run = 0;
  const frames = pts.map((p, i) => {
    if (i) run += lengths[i - 1];
    return { transform: `translate(${p[0] - item.x}px, ${p[1] - item.y}px)`, offset: run / total };
  });
  return [node.animate(frames, { delay: at, duration: travel, easing: SOFT, fill: item.until !== undefined ? "both" : "backwards" })];
}
