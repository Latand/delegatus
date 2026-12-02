"use client";

/*
 * The stage engine of both shows (design §4, §11.1). A slide is a declarative
 * final picture: items and arrows at stage pixels. Movement is laid over that
 * picture with the Web Animations API, over transforms, opacity, clip-path
 * and stroke-dashoffset:
 *
 *   - an item that was not on the previous slide enters at `at` ms: it rises,
 *     fades, pops, travels from `from` or along `path`, unfolds out of another
 *     box (`morph`, the film's card on its arc, §4.6) or opens as an iris;
 *   - an item that stood on the previous slide at another place glides there;
 *   - a transient (`until`) exists only while the slide plays;
 *   - inside an item, an element can appear (`data-xp-at`) or leave
 *     (`data-xp-until`) at a time, type its text (`data-xp-type-at`) or run
 *     an effect (`data-xp-fx`: bob, sweep, ring, blink, dim, pop, hand);
 *   - a solid line draws from its source with a dot riding its tip; a dashed
 *     link fades in under its dot; a pulse runs a dot along any drawn path.
 *
 * Under reduced motion nothing animates and transients are never drawn, so
 * every slide shows its final picture at once (design §9.4). No word sits
 * inside a scaling transform in a final picture: an unfolding box changes by
 * clipping, and its tilt ends upright.
 */

import { type CSSProperties, type ReactNode, useLayoutEffect, useRef } from "react";
import { Check, Clock, GitBranch, ListTodo, MessageSquare, Moon, Search, SendHorizontal, User, X } from "lucide-react";

import { RoleAvatar } from "@/components/brand/RoleAvatar";

export type Pt = [number, number];
/** A box by its centre and size, in stage pixels. */
export type Box = { x: number; y: number; w: number; h: number };
export type Tone = "accent" | "success" | "warning" | "muted";
export type Face = "you" | "orchestrator" | "builder" | "reviewer" | "legatus";

/** A box unfolding out of another (the film's card on its arc), or folding back into it. */
export type Morph = { other: Box; at?: number; dur?: number; back?: boolean; skin?: "accent" | "paper"; skinText?: string; apex?: number; tilts?: number[] };

type Base = {
  id: string;
  /** The map part this item is (design table 5.1), for the driver's part ledger. */
  part?: string;
  x: number;
  y: number;
  anchor?: "center" | "left" | "right";
  at?: number;
  until?: number;
  enter?: "rise" | "fade" | "pop" | "none";
  from?: Pt;
  path?: Pt[];
  travel?: number;
  morph?: Morph;
  /** Opens (or closes) as a growing circle from its centre, the film's iris (design §4.9). */
  iris?: { at?: number; dur?: number; out?: boolean };
  quiet?: boolean;
  /** Drawn over papers (a chip, a mark that travels). */
  top?: boolean;
  /** Delay of the quiet tone's transition, ms (A7's tone sweep). */
  delay?: number;
};

export type Timed = { at?: number; until?: number };
/** A task row's column word and dot: Inbox (ring), In progress (accent), waiting for your answer (warning), done. */
export type RowState = "inbox" | "progress" | "waiting" | "done";

export type Item = Base & (
  | { kind: "disc"; face: Face; size: number; name?: string; nameAt?: "below" | "above" | "left" | "right" | "below-left"; nameW?: number; nameUntil?: number; sub?: string; bezel?: boolean; halo?: number; away?: boolean; off?: boolean; fx?: string; tag?: { text: string } & Timed }
  | { kind: "square"; name: string; nameAt?: "below" | "left" | "right" }
  | { kind: "clock"; name: string; nameAt?: "right" | "below" | "left"; fx?: string }
  | { kind: "watch"; hand: number; fx?: string }
  | { kind: "row"; w: number; title: string; column: string; state: RowState; then?: { column: string; state: RowState; at: number }; press?: number; checkAt?: number; compact?: boolean }
  | { kind: "bubble"; text: string; typeAt?: number; w?: number }
  | { kind: "chip"; text: string; icon?: "check"; count?: number; countUntil?: number; face?: Face; mono?: boolean; tone?: Tone; fx?: string }
  | { kind: "label"; text: string; tone?: Tone | "secondary" | "primary"; strong?: boolean; w?: number; align?: "left" | "center" | "right" }
  | { kind: "mark"; icon: "cross" | "check"; tone: Tone }
  | { kind: "switch"; on: boolean; flipAt?: number; label: string; w?: number; fx?: string }
  | { kind: "box"; small: string; big: string; w: number }
  | { kind: "paper"; w: number; h: number; body: Paper; blankAt?: number }
);

export type Paper =
  | { kind: "question"; head: string; title: string; options: { text: string; pill?: string }[]; picked?: number; by?: Face; pickAt?: number; age?: { text: string; at?: number }[] }
  | { kind: "catalog"; head: string; field: string; first?: number; second?: number; again?: number; miss?: [number, number]; noneText: string; foundText: string; image: string; tile: number }
  | { kind: "log"; title: string; passed: string; owed: string; sent?: { text: string; at: number }; blink?: number; pad?: number }
  | { kind: "report"; head: string; title: string; line: string; link: string; linkAt?: number; switchLabel: string; ringAt?: number }
  | { kind: "record"; head: string; title: string; choice: string };

export type Arrow = {
  id: string;
  part?: string;
  /** An SVG path in absolute M, L and C commands, in stage pixels. */
  d: string;
  tone?: Tone;
  dashed?: boolean;
  head?: "chevron" | "bar" | "none";
  /** A 3 px dot where a dashed link meets the orchestrator's bezel. */
  endDot?: boolean;
  at?: number;
  dur?: number;
  until?: number;
  quiet?: boolean;
  width?: number;
  delay?: number;
};

/** A dot that runs along a drawn path while the slide plays. */
export type Pulse = { id: string; d: string; at: number; dur: number; tone?: Tone; reverse?: boolean };

export type Scene = { items: Item[]; arrows: Arrow[]; pulses?: Pulse[]; h: number; dur: number };

/* ─────────────────────────────── paths ─────────────────────────────── */

/** A cubic with level ends between two points: horizontal ("h") or vertical ("v") tangents. */
export function curve(a: Pt, b: Pt, level: "h" | "v" = "h", pull = 0.5): string {
  const [x1, y1] = a, [x2, y2] = b;
  if (level === "h") { const dx = (x2 - x1) * pull; return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`; }
  const dy = (y2 - y1) * pull;
  return `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
}
export const line = (...pts: Pt[]) => `M${pts.map(([x, y]) => `${x},${y}`).join(" L")}`;

/** Samples an M/L/C path into a polyline with cumulative lengths. */
function sample(d: string) {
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
function chevron(d: string) {
  const { at } = sample(d);
  const { p, dir } = at(0.85);
  const len = Math.hypot(...dir) || 1;
  const ux = dir[0] / len, uy = dir[1] / len;
  const s = 5;
  return `M${p[0] - ux * s - uy * s},${p[1] - uy * s + ux * s} L${p[0]},${p[1]} L${p[0] - ux * s + uy * s},${p[1] - uy * s - ux * s}`;
}
function bar(d: string) {
  const { at } = sample(d);
  const { p, dir } = at(1);
  const len = Math.hypot(...dir) || 1;
  const ux = dir[0] / len, uy = dir[1] / len;
  return `M${p[0] - uy * 7},${p[1] + ux * 7} L${p[0] + uy * 7},${p[1] - ux * 7}`;
}

/* ─────────────────────────────── drawing ─────────────────────────────── */

const TONE_TEXT: Record<Tone, string> = { accent: "text-accent", success: "text-success", warning: "text-warning", muted: "text-muted" };
const TONE_STROKE: Record<Tone, string> = { accent: "var(--color-accent)", success: "var(--color-success)", warning: "var(--color-warning)", muted: "var(--color-muted)" };

/** Timing attributes for an element inside an item. */
const timed = (t: Timed = {}) => ({ "data-xp-at": t.at, "data-xp-until": t.until });

/** Text that types itself, one character every 35 ms from `at` (design §4.9). */
function Typed({ text, at }: { text: string; at?: number }) {
  if (at === undefined) return <>{text}</>;
  return <span data-xp-type-at={at}>{[...text].map((ch, i) => <span key={i} data-xp-ch="">{ch}</span>)}</span>;
}

/** A character: the product's RoleAvatar in a dark disc, or the person as a cream outline icon. */
export function FaceDisc({ face, size, away, off, ring = true }: { face: Face; size: number; away?: boolean; off?: boolean; ring?: boolean }) {
  const look = away ? "xp-away" : off ? "xp-off" : "";
  return (
    <span data-xp-disc={face} className={`xp-ink xp-disc relative flex shrink-0 items-center justify-center overflow-hidden rounded-full ${ring ? "border border-strong bg-raised" : ""} ${look}`} style={{ width: size, height: size }}>
      {face === "you"
        ? <User aria-hidden width={Math.round(size * 0.5)} height={Math.round(size * 0.5)} strokeWidth={1.75} className="text-brand" />
        : <RoleAvatar role={face === "legatus" ? "legatus" : face} size={Math.round(size * (ring ? 0.86 : 1))} className="xp-face" />}
    </span>
  );
}

/** The orchestrator's watch bezel: 60 minute ticks and a lavender arc over its right third (design §4.2). */
function Bezel({ size }: { size: number }) {
  const r = size / 2;
  const ticks = Array.from({ length: 60 }, (_, i) => {
    const a = (i / 60) * Math.PI * 2;
    const r1 = r - 2.5, r2 = r - (i % 5 ? 4.5 : 6);
    return `M${r + Math.cos(a) * r1},${r + Math.sin(a) * r1} L${r + Math.cos(a) * r2},${r + Math.sin(a) * r2}`;
  }).join(" ");
  const arc = (from: number, to: number) => {
    const p = (deg: number) => [r + Math.cos((deg * Math.PI) / 180) * (r - 1.5), r + Math.sin((deg * Math.PI) / 180) * (r - 1.5)];
    const [x1, y1] = p(from), [x2, y2] = p(to);
    return `M${x1},${y1} A${r - 1.5},${r - 1.5} 0 0 1 ${x2},${y2}`;
  };
  return (
    <svg aria-hidden width={size} height={size} className="xp-ink absolute inset-0 overflow-visible">
      <circle cx={r} cy={r} r={r - 0.5} fill="var(--color-board)" stroke="var(--color-strong)" />
      <path d={ticks} stroke="var(--color-muted)" strokeWidth={0.75} />
      <g className="xp-arc" style={{ transformOrigin: `${r}px ${r}px` }}>
        <path d={arc(-60, 60)} fill="none" stroke="var(--color-accent)" strokeWidth={2.5} strokeLinecap="round" />
      </g>
    </svg>
  );
}

function Name({ text, at, w, strong = true, sub = false, until }: { text: string; at: string; w?: number; strong?: boolean; sub?: boolean; until?: number }) {
  const place: Record<string, string> = sub && at === "right" ? { right: "left-full bottom-1/2 ml-3 mb-[1px]" } : {
    below: "left-1/2 top-full mt-1.5 -translate-x-1/2 text-center",
    above: "left-1/2 bottom-full mb-1.5 -translate-x-1/2 text-center",
    left: "right-full top-1/2 mr-2 -translate-y-1/2 text-right",
    right: "left-full top-1/2 ml-2 -translate-y-1/2",
    "below-left": "right-1/2 top-full mt-1.5 mr-2 text-right",
  };
  return (
    <span data-xp-text="" data-xp-until={until} className={`absolute leading-[16px] text-body text-brand ${strong ? "font-semibold" : ""} ${w ? "" : "whitespace-nowrap"} ${place[at]}`} style={w ? { width: w } : undefined}>{text}</span>
  );
}

function Sub({ text, at, w }: { text: string; at: string; w?: number }) {
  const place = at === "right" ? "left-full top-1/2 ml-3 mt-[1px]" : "left-1/2 top-full mt-[24px] -translate-x-1/2 text-center";
  return <span data-xp-text="" className={`absolute text-label leading-[14px] text-secondary ${w ? "" : "whitespace-nowrap"} ${place}`} style={w ? { width: w } : undefined}>{text}</span>;
}

/** The product's switch track and knob (ProjectSettingRow.tsx), drawn: part of the picture, never pressable. */
function DrawnSwitch({ on, flipAt, tone = "stage" }: { on: boolean; flipAt?: number; tone?: "stage" | "paper" }) {
  const track = (state: boolean) => state
    ? "border-accent bg-accent"
    : tone === "paper" ? "xp-paper-off" : "border-strong bg-well";
  /* On: the product's knob is the card surface (MergeOnReviewRow.tsx); the dark theme repaints .bg-brand with the accent. */
  const knob = (state: boolean) => (state ? "translate-x-[17px] bg-card shadow" : `translate-x-[1px] ${tone === "paper" ? "xp-paper-knob" : "bg-muted"}`);
  const draw = (state: boolean, t?: Timed) => (
    <span {...timed(t)} className={`xp-ink col-start-1 row-start-1 block h-5 w-9 rounded-full border ${track(state)}`}>
      <span className={`mt-[1px] block h-4 w-4 rounded-full ${knob(state)}`} />
    </span>
  );
  if (flipAt === undefined) return <span className="grid shrink-0">{draw(on)}</span>;
  return <span className="grid shrink-0">{draw(!on, { until: flipAt })}{draw(on, { at: flipAt })}</span>;
}

function Option({ text, pill, picked, by, at }: { text: string; pill?: string; picked: boolean; by?: Face; at?: number }) {
  const mark = (state: boolean) => state && by
    ? <span className="col-start-1 row-start-1"><FaceDisc face={by} size={16} ring={by === "you"} /></span>
    : <span className={`xp-ink col-start-1 row-start-1 m-[2px] block h-3 w-3 rounded-full border-[1.5px] ${state ? "xp-paper-radio-on" : "xp-paper-radio"}`} />;
  return (
    <span className={`relative flex items-center gap-2 rounded-[6px] px-2 py-[5px] ${picked ? "xp-paper-picked" : "xp-paper-option"}`} data-xp-line="">
      {/* Before the pick, the picked option wears the plain look; a still stage draws only the final one. */}
      {picked && at !== undefined ? <span data-xp-until={at} className="xp-paper-option absolute inset-0 rounded-[6px]" /> : null}
      <span className="relative grid shrink-0">
        {picked && at !== undefined ? <><span data-xp-until={at} className="col-start-1 row-start-1 grid">{mark(false)}</span><span data-xp-at={at} className="col-start-1 row-start-1 grid">{mark(true)}</span></> : mark(picked)}
      </span>
      <span data-xp-text="" className={`relative whitespace-nowrap text-ui leading-[16px] ${picked ? "font-semibold" : ""}`}>{text}</span>
      {pill ? <span data-xp-text="" className="xp-paper-pill relative ml-auto whitespace-nowrap rounded-full px-1.5 text-label leading-4">{pill}</span> : null}
    </span>
  );
}

/** A crop of 02-tasks.svg (viewBox 1440×660): the source rectangle at x `sx`, y 253, `sw` × 246, drawn `w` wide (design §7.2). */
function tile(image: string, w: number, sx: number, sw: number): CSSProperties {
  const k = w / sw;
  return { width: Math.round(w), height: Math.round(246 * k), backgroundImage: `url(${image})`, backgroundSize: `${1440 * k}px auto`, backgroundPosition: `${-sx * k}px ${-253 * k}px` };
}

function paperBody(body: Paper): ReactNode {
  switch (body.kind) {
    case "question":
      return (
        <span className="flex flex-col gap-1.5">
          <span className="flex items-center gap-1.5" data-xp-line="">
            <MessageSquare aria-hidden width={13} height={13} className="xp-paper-soft shrink-0" />
            <span data-xp-text="" className="xp-paper-soft min-w-0 flex-1 text-label leading-[14px]">{body.head}</span>
            {(body.age ?? []).length ? (
              <span className="grid">
                {(body.age ?? []).map((age, i, all) => (
                  <span key={age.text} data-xp-text="" {...timed({ at: age.at, until: all[i + 1]?.at })} className="xp-paper-soft col-start-1 row-start-1 whitespace-nowrap text-right text-label leading-[14px] tabular-nums">{age.text}</span>
                ))}
              </span>
            ) : null}
          </span>
          <span className="xp-paper-rule block h-px" data-xp-line="" />
          <span data-xp-text="" data-xp-line="" className="text-title font-semibold leading-[19px]">{body.title}</span>
          <span className="flex flex-col gap-1">
            {body.options.map((option, index) => <Option key={option.text} text={option.text} pill={option.pill} picked={body.picked === index} by={body.by} at={body.picked === index ? body.pickAt : undefined} />)}
          </span>
        </span>
      );
    case "catalog": {
      /* Compact, beside the reviewer (design A4): the pictures on the left; the head and the field over the result
         line on the right. The failed try stays on the paper, struck through, above the passed one. */
      const typed = (text: string, at?: number, until?: number) => (
        <span data-xp-text="" {...timed({ until })} className="col-start-1 row-start-1 whitespace-nowrap text-ui leading-[16px]"><Typed text={text} at={at} /></span>
      );
      const miss = body.miss;
      const none = (struck: boolean, t?: Timed) => (
        <span data-xp-text="" {...timed(t)} className={`xp-paper-warning col-start-1 row-start-1 whitespace-nowrap text-ui font-semibold leading-[16px] ${struck ? "line-through decoration-[1.5px]" : ""}`}>{body.noneText}</span>
      );
      return (
        <span className="flex items-center gap-2.5">
          <span className="flex shrink-0 gap-1" data-xp-line="">
            <span data-xp-fx={miss ? `dim:${miss[0]}:${miss[1]}` : undefined} className="xp-tile xp-tile-lamp block rounded-[4px]" style={tile(body.image, body.tile, 745, 356)} />
            {miss ? <span data-xp-until={miss[1]} data-xp-fx={`dim:${miss[0]}:${miss[1] + 400}`} className="xp-tile xp-tile-chair block rounded-[4px]" style={tile(body.image, body.tile * 235 / 356, 1115, 235)} /> : null}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex items-center gap-1.5" data-xp-line="">
              <span data-xp-text="" className="shrink-0 text-ui font-semibold leading-[16px]">{body.head}</span>
              <span className="xp-paper-field flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded-[6px] border px-2">
                <Search aria-hidden width={12} height={12} className="xp-paper-soft shrink-0" />
                <span className="grid min-w-0">
                  {body.first !== undefined ? typed(body.field, body.first, body.again) : null}
                  {typed(body.field, body.second)}
                </span>
              </span>
            </span>
            <span className="flex flex-wrap items-center gap-x-2.5" data-xp-line="">
              <span className="grid">{miss ? <>{none(false, { at: miss[0], until: miss[1] })}{none(true, { at: miss[1] })}</> : none(true)}</span>
              <span data-xp-text="" {...timed({ at: miss?.[1] })} className="xp-paper-success whitespace-nowrap text-ui font-semibold leading-[16px]">{body.foundText}</span>
            </span>
          </span>
        </span>
      );
    }
    case "log":
      return (
        <span className="relative flex flex-col gap-1.5 pl-3" style={body.pad ? { paddingLeft: body.pad } : undefined}>
          {/* The notebook's spiral rings along its left edge (design A5). */}
          <span aria-hidden className="absolute -left-1 top-0 flex h-full flex-col justify-around" style={body.pad ? { left: body.pad - 16 } : undefined}>
            {[0, 1, 2, 3].map((i) => <span key={i} className="xp-paper-ring block h-2 w-2 rounded-full border" />)}
          </span>
          <span data-xp-text="" data-xp-line="" className="text-title font-semibold leading-[19px]">{body.title}</span>
          <span className="xp-paper-rule block h-px" data-xp-line="" />
          <span data-xp-text="" data-xp-line="" className="xp-paper-success text-ui font-semibold leading-[16px]">{body.passed}</span>
          <span className="grid" data-xp-line="">
            <span data-xp-text="" {...timed({ until: body.sent?.at })} data-xp-fx={body.blink !== undefined ? `blink:${body.blink}` : undefined} className="xp-paper-warning col-start-1 row-start-1 text-ui font-semibold leading-[16px]">{body.owed}</span>
            {body.sent ? <span data-xp-text="" data-xp-at={body.sent.at} className="xp-paper-success col-start-1 row-start-1 text-ui font-semibold leading-[16px]">{body.sent.text}</span> : null}
          </span>
        </span>
      );
    case "report":
      return (
        <span className="flex flex-col gap-1.5">
          <span className="flex items-center gap-1.5" data-xp-line="">
            <FaceDisc face="orchestrator" size={16} ring={false} />
            <span data-xp-text="" className="xp-paper-soft text-label leading-[14px]">{body.head}</span>
          </span>
          <span className="xp-paper-rule block h-px" data-xp-line="" />
          <span data-xp-text="" data-xp-line="" className="text-title font-semibold leading-[19px]">{body.title}</span>
          <span data-xp-text="" data-xp-line="" className="xp-paper-success text-ui font-semibold leading-[16px]">{body.line}</span>
          <span data-xp-line="" {...timed({ at: body.linkAt })} className="flex items-center gap-1">
            <GitBranch aria-hidden width={12} height={12} className="xp-paper-link shrink-0" />
            <span data-xp-text="" className="xp-paper-link text-ui font-semibold leading-[16px] underline underline-offset-2">{body.link}</span>
          </span>
          <span className="xp-paper-rule block h-px" data-xp-line="" />
          <span className="flex items-center gap-2" data-xp-line="">
            <span className="relative grid shrink-0">
              <DrawnSwitch on={false} tone="paper" />
              {body.ringAt !== undefined ? <span data-xp-fx={`ring:${body.ringAt}`} className="xp-ring-pulse pointer-events-none absolute -inset-[3px] rounded-full opacity-0" /> : null}
            </span>
            <span data-xp-text="" className="text-label leading-[14px]">{body.switchLabel}</span>
          </span>
        </span>
      );
    case "record":
      return (
        <span className="flex flex-col gap-1.5">
          <span data-xp-text="" data-xp-line="" className="xp-paper-success text-label font-semibold leading-[14px]">{body.head}</span>
          <span data-xp-text="" data-xp-line="" className="text-ui font-semibold leading-[16px]">{body.title}</span>
          <span data-xp-line="" className="flex items-center gap-1.5">
            <FaceDisc face="legatus" size={16} />
            <span data-xp-text="" className="xp-paper-link text-ui font-semibold leading-[16px]">{body.choice}</span>
          </span>
        </span>
      );
  }
}

function body(item: Item): ReactNode {
  switch (item.kind) {
    case "disc": {
      const at = item.nameAt ?? "below";
      return (
        <span className="relative block" style={{ width: item.bezel ? item.size + 12 : item.size, height: item.bezel ? item.size + 12 : item.size }}>
          {item.bezel ? <span data-xp-fx={item.fx} className="absolute inset-0"><Bezel size={item.size + 12} /></span> : null}
          {item.halo !== undefined ? <span data-xp-at={item.halo || undefined} className="xp-halo absolute rounded-full" style={{ inset: item.bezel ? 0 : -6 }} /> : null}
          <span data-xp-fx={item.bezel ? undefined : item.fx} className={`absolute ${item.bezel ? "left-[6px] top-[6px]" : "inset-0"}`}>
            <FaceDisc face={item.face} size={item.size} away={item.away} off={item.off} />
          </span>
          {item.away ? <span className="xp-ink absolute -right-1 -top-1 flex h-[18px] w-[18px] items-center justify-center rounded-full border border-strong bg-raised text-accent"><Moon aria-hidden width={11} height={11} /></span> : null}
          {item.name ? <Name text={item.name} at={at} w={item.nameW} sub={Boolean(item.sub)} until={item.nameUntil} /> : null}
          {item.sub ? <Sub text={item.sub} at={at} w={item.nameW} /> : null}
          {item.tag ? <span data-xp-text="" {...timed(item.tag)} className="absolute left-full top-0 ml-1 whitespace-nowrap rounded-full bg-accent-soft px-1.5 text-label leading-4 text-accent">{item.tag.text}</span> : null}
        </span>
      );
    }
    case "square":
      return (
        <span className="relative block h-12 w-12">
          <span className="xp-ink xp-square flex h-12 w-12 items-center justify-center rounded-[12px] border">
            <ListTodo aria-hidden width={22} height={22} strokeWidth={1.75} className="text-brand" />
          </span>
          <Name text={item.name} at={item.nameAt ?? "below"} />
        </span>
      );
    case "clock":
      return (
        <span className="relative block h-8 w-8">
          <span data-xp-fx={item.fx} className="xp-ink xp-square flex h-8 w-8 items-center justify-center rounded-full border">
            <Clock aria-hidden width={16} height={16} strokeWidth={2} className="text-accent" />
          </span>
          <Name text={item.name} at={item.nameAt ?? "right"} strong={false} />
        </span>
      );
    case "watch": {
      const r = 40;
      const bars = Array.from({ length: 12 }, (_, i) => {
        const a = (i / 12) * Math.PI * 2;
        return `M${r + Math.cos(a) * 29},${r + Math.sin(a) * 29} L${r + Math.cos(a) * 34},${r + Math.sin(a) * 34}`;
      }).join(" ");
      const ticks = Array.from({ length: 60 }, (_, i) => {
        const a = (i / 60) * Math.PI * 2;
        return `M${r + Math.cos(a) * 36},${r + Math.sin(a) * 36} L${r + Math.cos(a) * 38},${r + Math.sin(a) * 38}`;
      }).join(" ");
      return (
        <span className="relative block h-20 w-20">
          <svg aria-hidden width={80} height={80} className="xp-ink absolute inset-0">
            <circle cx={r} cy={r} r={39} fill="var(--color-board)" stroke="var(--color-strong)" strokeWidth={2} />
            <path d={ticks} stroke="var(--color-muted)" strokeWidth={0.75} />
            <path d={bars} stroke="var(--color-brand)" strokeWidth={2} strokeLinecap="round" />
            <g data-xp-fx={item.fx} className="xp-hand" style={{ transformOrigin: "40px 40px", rotate: `${item.hand}deg` }}>
              <path d="M40,40 L40,13" stroke="var(--color-accent)" strokeWidth={2.5} strokeLinecap="round" />
            </g>
            <circle cx={r} cy={r} r={3} fill="var(--color-accent)" />
          </svg>
        </span>
      );
    }
    case "row": {
      const dot = (state: RowState) => state === "progress" ? "bg-accent" : state === "done" ? "bg-success" : state === "waiting" ? "bg-warning" : "border border-muted";
      const check = item.checkAt !== undefined || item.state === "done"
        ? <Check {...timed({ at: item.checkAt })} aria-hidden width={14} height={14} className={`xp-ink relative shrink-0 text-success ${item.compact ? "" : "ml-auto"}`} />
        : null;
      const column = (text: string, state: RowState, t?: Timed) => (
        <span {...timed(t)} className="col-start-1 row-start-1 flex items-center gap-1">
          <span className={`xp-ink block h-[7px] w-[7px] shrink-0 rounded-full ${dot(state)}`} />
          <span data-xp-text="" className="whitespace-nowrap text-label leading-[14px] text-secondary">{text}</span>
          {/* Narrow rows carry the ✓ after the column word, so it never meets the title. */}
          {item.compact ? check : null}
        </span>
      );
      return (
        <span className="xp-box relative flex items-center gap-2 overflow-hidden rounded-[8px] border border-strong bg-raised px-2 py-[3px]" style={{ width: item.w }}>
          {item.press !== undefined ? <span data-xp-at={item.press} className="absolute inset-0 bg-accent-soft" /> : null}
          {item.compact ? null : (
            <span className="xp-ink relative flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px] bg-accent-soft text-accent">
              <Search aria-hidden width={12} height={12} />
            </span>
          )}
          <span className="relative flex min-w-0 flex-col">
            <span data-xp-text="" className={`whitespace-nowrap font-semibold leading-[15px] text-primary ${item.compact ? "text-label" : "text-ui"}`}>{item.title}</span>
            <span className="grid">
              {item.then ? <>{column(item.column, item.state, { until: item.then.at })}{column(item.then.column, item.then.state, { at: item.then.at })}</> : column(item.column, item.state)}
            </span>
          </span>
          {item.compact ? null : check}
        </span>
      );
    }
    case "bubble":
      return (
        <span className="xp-box flex h-8 items-center gap-2 rounded-full border border-strong bg-raised pl-3 pr-1" style={item.w ? { width: item.w } : undefined}>
          <span data-xp-text="" className="min-w-0 flex-1 whitespace-nowrap text-ui leading-[16px] text-primary"><Typed text={item.text} at={item.typeAt} /></span>
          <span className="xp-ink flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-sunken"><SendHorizontal aria-hidden width={12} height={12} /></span>
        </span>
      );
    case "chip":
      return (
        <span data-xp-fx={item.fx} className="xp-box inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-full border border-strong bg-raised px-2 text-label font-semibold text-primary">
          {item.face ? <FaceDisc face={item.face} size={14} ring={false} /> : null}
          {item.icon ? <Check aria-hidden width={12} height={12} className="xp-ink text-success" /> : null}
          <span data-xp-text="" className={`${item.mono ? "font-mono" : ""} ${item.tone ? TONE_TEXT[item.tone] : ""}`}>{item.text}</span>
          {item.count !== undefined ? <span data-xp-text="" data-xp-until={item.countUntil} className="-mr-1 min-w-4 rounded-full bg-accent px-1 text-center tabular-nums leading-4 text-sunken">{item.count}</span> : null}
        </span>
      );
    case "label": {
      const tone = item.tone === "primary" ? "text-primary" : item.tone === "secondary" || !item.tone ? "text-secondary" : TONE_TEXT[item.tone];
      return <span data-xp-text="" className={`block text-label leading-[14px] ${tone} ${item.strong ? "font-semibold" : ""} ${item.w ? "" : "whitespace-nowrap"} ${item.align === "right" ? "text-right" : item.align === "center" ? "text-center" : ""}`} style={item.w ? { width: item.w } : undefined}>{item.text}</span>;
    }
    case "mark":
      return (
        <span className={`xp-ink flex h-[18px] w-[18px] items-center justify-center rounded-full border border-current bg-sunken ${TONE_TEXT[item.tone]}`}>
          {item.icon === "cross" ? <X aria-hidden width={11} height={11} strokeWidth={2.5} /> : <Check aria-hidden width={11} height={11} strokeWidth={2.5} />}
        </span>
      );
    case "switch":
      return (
        <span className="xp-box flex items-center gap-2.5 rounded-full border border-strong bg-raised py-1.5 pl-2 pr-3" style={item.w ? { width: item.w } : undefined}>
          <span className="relative grid shrink-0">
            <DrawnSwitch on={item.on} flipAt={item.flipAt} />
            {item.fx ? <span data-xp-fx={item.fx} className="xp-ring-pulse pointer-events-none absolute -inset-[3px] rounded-full opacity-0" /> : null}
          </span>
          <span data-xp-text="" className="text-ui font-semibold leading-[16px] text-primary">{item.label}</span>
        </span>
      );
    case "box":
      return (
        <span className="xp-box flex items-center gap-2 rounded-[8px] border border-strong bg-raised px-2.5 py-1.5" style={{ width: item.w }}>
          <Clock aria-hidden width={14} height={14} className="xp-ink shrink-0 text-secondary" />
          <span className="flex min-w-0 flex-col">
            <span data-xp-text="" className="text-label leading-[14px] text-secondary">{item.small}</span>
            <span data-xp-text="" className="text-ui font-semibold leading-[16px] text-primary">{item.big}</span>
          </span>
        </span>
      );
    case "paper":
      return (
        <span className="xp-paper-stack relative block" style={{ width: item.w, height: item.h }}>
          <span className="xp-paper-under absolute left-[6px] top-[6px] block rounded-[10px]" style={{ width: item.w, height: item.h }} />
          <span className="xp-paper xp-box absolute inset-0 block overflow-hidden rounded-[10px] px-3 py-3">
            <span className="xp-paper-content block" data-xp-fx={item.blankAt !== undefined ? `blank:${item.blankAt}` : undefined}>{paperBody(item.body)}</span>
            <span className="xp-paper-skin pointer-events-none absolute inset-0 flex items-center justify-center rounded-[10px] opacity-0">
              <span className="xp-paper-skin-text whitespace-nowrap text-ui font-semibold" />
            </span>
          </span>
        </span>
      );
  }
}

function itemStyle(item: Item): CSSProperties {
  const translate = item.anchor === "left" ? "0 -50%" : item.anchor === "right" ? "-100% -50%" : "-50% -50%";
  return { left: item.x, top: item.y, translate, ...(item.delay ? { ["--xp-delay" as string]: `${item.delay}ms` } : {}) };
}

/** One layer of items and arrows. */
export function Layer({ scene, width, motion }: { scene: Scene; width: number; motion: boolean }) {
  const items = motion ? scene.items : scene.items.filter((item) => item.until === undefined);
  const arrows = motion ? scene.arrows : scene.arrows.filter((arrow) => arrow.until === undefined);
  const raised = (item: Item) => item.kind === "paper" || item.kind === "watch" || item.top;
  const draw = (item: Item) => (
    <div key={item.id} data-xp-item={item.id} data-xp-kind={item.kind} data-xp-part={item.part} data-xp-quiet={item.quiet ? "" : undefined} data-xp-raised={raised(item) ? "" : undefined} className={`xp-item absolute ${raised(item) ? "z-[2]" : ""}`} style={itemStyle(item)}>
      {body(item)}
    </div>
  );
  return (
    <div data-xp-layer="main" className="absolute inset-0">
      <svg className="pointer-events-none absolute inset-0 overflow-visible" width={width} height={scene.h} aria-hidden>
        {arrows.map((arrow) => {
          const stroke = TONE_STROKE[arrow.tone ?? "accent"];
          const head = arrow.head ?? (arrow.dashed ? "none" : "chevron");
          const end = sample(arrow.d).end;
          return (
            <g key={arrow.id} data-xp-arrow={arrow.id} data-xp-part={arrow.part} data-xp-quiet={arrow.quiet ? "" : undefined} className="xp-arrow" style={{ color: stroke, ...(arrow.delay ? { ["--xp-delay" as string]: `${arrow.delay}ms` } : {}) }}>
              <path d={arrow.d} fill="none" stroke="currentColor" strokeWidth={arrow.width ?? 1.5} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={arrow.dashed ? "4 4" : undefined} />
              {head === "chevron" ? <path data-xp-head="" d={chevron(arrow.d)} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" /> : null}
              {head === "bar" ? <path data-xp-head="" d={bar(arrow.d)} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" /> : null}
              {arrow.endDot ? <circle data-xp-head="" cx={end[0]} cy={end[1]} r={2.5} fill="currentColor" /> : null}
            </g>
          );
        })}
      </svg>
      {items.filter((item) => !raised(item)).map(draw)}
      {items.filter(raised).map(draw)}
      {motion ? <div data-xp-dots="" className="pointer-events-none absolute inset-0 z-[3]" /> : null}
    </div>
  );
}

/* ─────────────────────────────── movement ─────────────────────────────── */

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

/** Starts every movement of a layer; resolves when all of them end. */
export function animateLayer(root: HTMLElement, scene: Scene, previous: Scene | null): Promise<unknown> {
  const before = new Map(previous?.items.map((item) => [item.id, item]) ?? []);
  const beforeArrows = new Set(previous?.arrows.map((arrow) => arrow.id) ?? []);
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
          running.push(skin.animate([{ opacity: 1 }, { opacity: 1, offset: 0.4 }, { opacity: 0, offset: 0.7 }, { opacity: 0 }], { delay: mat, duration: dur, fill: "backwards" }));
          running.push(skinText.animate([{ opacity: 1 }, { opacity: 0, offset: 0.4 }, { opacity: 0 }], { delay: mat, duration: dur, fill: "backwards" }));
          running.push(under.animate([{ opacity: 0 }, { opacity: 0, offset: 0.6 }, { opacity: 1 }], { delay: mat, duration: dur, fill: "backwards" }));
          lines.forEach((el, i) => running.push(el.animate([{ opacity: 0 }, { opacity: 1 }], { delay: mat + dur * 0.7 + i * 60, duration: 220, fill: "backwards" })));
        } else {
          running.push(skin.animate([{ opacity: 0 }, { opacity: 1, offset: 0.3 }, { opacity: 1 }], { delay: mat, duration: dur, fill: "both" }));
          running.push(skinText.animate([{ opacity: 0 }, { opacity: 0, offset: 0.6 }, { opacity: 1 }], { delay: mat, duration: dur, fill: "both" }));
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
      const total = item.until + 160;
      const atOnce = at === 0 && item.enter === "none";
      running.push(node.animate([
        ...(atOnce ? [{ opacity: 1, offset: 0 }] : [{ opacity: 0, offset: 0 }, { opacity: 0, offset: at / total }, { opacity: 1, offset: Math.min(1, (at + 120) / total) }]),
        { opacity: 1, offset: item.until / total }, { opacity: 0, offset: 1 },
      ], { duration: total, fill: "both" }));
      if (item.path) running.push(...travelAlong(node, item, at, travel));
      else if (item.from) running.push(node.animate([{ transform: `translate(${item.from[0] - item.x}px, ${item.from[1] - item.y}px)` }, { transform: "none" }], { delay: at, duration: travel, easing: EASE, fill: "both" }));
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
    const fresh = !beforeArrows.has(arrow.id) || arrow.until !== undefined;
    if (fresh) {
      if (arrow.dashed) {
        running.push(group.animate([{ opacity: 0 }, { opacity: 1 }], { delay: at, duration: dur, fill: "backwards" }));
      } else {
        const length = path.getTotalLength();
        running.push(path.animate([{ strokeDasharray: `${length} ${length}`, strokeDashoffset: length }, { strokeDasharray: `${length} ${length}`, strokeDashoffset: 0 }], { delay: at, duration: dur, easing: SOFT, fill: "backwards" }));
        for (const head of heads) running.push(fadeIn(head, at + dur * (arrow.head === "bar" ? 0.95 : 0.8), 80));
      }
      if (dots) running.push(...ride(dots, arrow.d, at, dur, arrow.tone ?? "accent"));
    }
    if (arrow.until !== undefined) running.push(fadeOut(group, arrow.until, 300));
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

/** The points of a path, for a token that rides it. */
export function along(d: string, n = 16): Pt[] {
  const { at } = sample(d);
  return Array.from({ length: n + 1 }, (_, i) => at(i / n).p.map((v) => Math.round(v * 10) / 10) as Pt);
}

/** The stage: draws the scene, and on each change plays the movement into it. */
export function Stage({ scene, width, motion, slideKey, restart, film, onSettled }: {
  scene: Scene; width: number; motion: boolean; slideKey: string; restart: number; film: boolean; onSettled: (key: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef<{ scene: Scene; key: string; restart: number } | null>(null);
  useLayoutEffect(() => {
    const node = root.current!;
    /* CSS transitions (the quiet tone returning on A7) keep running; only this engine's animations restart. */
    for (const animation of node.getAnimations({ subtree: true })) if (!(animation instanceof CSSTransition) && !(animation instanceof CSSAnimation)) animation.cancel();
    /* A restart (autoplay starting, Play again) draws its first slide from an empty stage. */
    const before = previous.current?.restart === restart ? previous.current : null;
    previous.current = { scene, key: slideKey, restart };
    if (!motion) { onSettled(slideKey); return; }
    const layer = node.querySelector<HTMLElement>("[data-xp-layer=main]")!;
    let live = true;
    void animateLayer(layer, scene, before?.key === slideKey ? null : before?.scene ?? null).then(() => { if (live) onSettled(slideKey); });
    return () => { live = false; };
  }, [scene, slideKey, restart, motion, onSettled]);
  return (
    <div ref={root} data-xp-stage="" data-xp-still={motion ? undefined : ""} data-theme={film ? "dark" : undefined} aria-hidden
      className="xp-stage relative mx-auto overflow-hidden rounded-[8px]" style={{ width, height: scene.h }}>
      <Layer scene={scene} width={width} motion={motion} />
    </div>
  );
}
