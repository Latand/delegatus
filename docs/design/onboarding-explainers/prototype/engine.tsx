"use client";

/*
 * The stage engine every variant shares (design §6). A slide is a declarative
 * final picture: a list of items and arrows at stage pixels. Movement is laid
 * over that picture with the Web Animations API, transforms and opacity only:
 *
 *   - an item that was not on the previous slide enters at `at` ms (rise,
 *     clip or pop), or travels in from `from` when it has one;
 *   - an item that was on the previous slide at another place glides there
 *     (600 ms, the product's standard easing);
 *   - a transient item (`until`) exists only while the slide plays: it shows
 *     at `at`, may travel from `from` (through `via`) or along a drawn `path`,
 *     and fades at `until`.
 *
 * Under reduced motion nothing animates and transients are never drawn, so
 * every slide shows its final picture at once (design §7.4). Labels are never
 * inside a scaling transform; only `pop` scales, and only for 160 ms.
 */

import { type CSSProperties, type ReactNode, useLayoutEffect, useRef } from "react";
import {
  Check, CircleHelp, ClipboardList, Clock, FileText, GitBranch, GitMerge, Landmark, ListTodo, Lock, MessageSquare,
  Monitor, Moon, Package, ScrollText, Server, Sun, User, X,
} from "lucide-react";

import { RoleAvatar } from "@/components/brand/RoleAvatar";

export const ICONS = {
  check: Check, help: CircleHelp, form: ClipboardList, clock: Clock, report: FileText, branch: GitBranch, merge: GitMerge,
  legatus: Landmark, task: ListTodo, lock: Lock, message: MessageSquare, install: Monitor, moon: Moon, package: Package,
  log: ScrollText, server: Server, sun: Sun, user: User, cross: X,
} as const;
export type IconName = keyof typeof ICONS;
export type Tone = "accent" | "success" | "warning" | "muted";
export type Role = "you" | "orchestrator" | "builder" | "reviewer" | "deployer" | "legatus";

type Base = {
  id: string;
  x: number;
  y: number;
  /** "left": x is the left edge; "center" (default): x is the centre. y is always the centre. */
  anchor?: "left" | "center";
  /** ms after the slide starts at which the item enters (or a transient shows). */
  at?: number;
  /** ms before an item that stood on the previous slide glides to its new place; `at` when absent. */
  moveAt?: number;
  /** A transient: gone from the final picture, faded out at this ms. */
  until?: number;
  /** Travel start (centre, stage px). */
  from?: [number, number];
  via?: [number, number];
  /** A travel along several points (stage px), in place of from/via: the token follows a drawn path. */
  path?: [number, number][];
  travel?: number;
  enter?: "rise" | "pop" | "none";
  /** Drawn quiet: strokes and fills recede, words keep their tone (variant 1). */
  quiet?: boolean;
};

export type Item = Base & (
  | { kind: "actor"; role: Role; size: number; label?: string; labelSize?: "ui" | "body"; asleep?: boolean; grey?: boolean; badge?: "sun" | "moon" | "check" | "cross"; ring?: boolean }
  | { kind: "chip"; icon?: IconName; text: string; count?: number }
  | { kind: "card"; text: string; w: number; dot?: boolean; done?: boolean; tag?: string; column?: string; compact?: boolean }
  | { kind: "bubble"; text: string; icon?: IconName }
  | { kind: "board"; w: number; h: number; columns: string[]; weights?: number[] }
  | { kind: "mark"; icon: IconName; tone: Tone; size?: number }
  | { kind: "label"; text: string; tone?: "secondary" | "muted" | Tone; mono?: boolean; icon?: IconName; strong?: boolean; w?: number }
  | { kind: "switch"; on: boolean; label?: string; labelW?: number; mini?: boolean; disc?: boolean }
  | { kind: "frame"; w: number; h: number; text: string }
  | { kind: "form"; w: number; title: string; options?: { text: string; recommended?: string }[]; picked?: number; locked?: string; signer?: "legatus" | "you" }
  | { kind: "row"; w: number; time: string; project: string; signerRole: "legatus" | "you"; choice: string; change?: string; pressed?: boolean }
  | { kind: "lane"; w: number; running: boolean }
  | { kind: "node"; icon: IconName; text: string; mono?: boolean; badge?: "check" }
  | { kind: "button"; text: string; pressed?: boolean }
  | { kind: "lanebox"; w: number; h: number }
);

export type Arrow = {
  id: string;
  /** Points of a polyline, or two points with a bend (quadratic, perpendicular offset in px). */
  pts: [number, number][];
  bend?: number;
  tone?: Tone;
  dashed?: boolean;
  head?: boolean;
  /** Ends in a bar across the line: the reach stops here. */
  stop?: boolean;
  at?: number;
  until?: number;
  quiet?: boolean;
};

/** `dock`: items that stay put while the scene around them changes (variant 2's corner token). */
export type Scene = { items: Item[]; arrows: Arrow[]; h: number; dock?: Item[] };

const TONE_TEXT: Record<Tone, string> = { accent: "text-accent", success: "text-success", warning: "text-warning", muted: "text-muted" };
const TONE_SOFT: Record<Tone, string> = { accent: "bg-accent-soft", success: "bg-success-soft", warning: "bg-warning-soft", muted: "bg-well" };
const TONE_STROKE: Record<Tone, string> = { accent: "var(--color-accent)", success: "var(--color-success)", warning: "var(--color-warning)", muted: "var(--color-muted)" };

const ROLE_RING: Record<Role, string> = {
  you: "var(--color-brand)", orchestrator: "var(--rf-orchestrator)", builder: "var(--rf-builder)", reviewer: "var(--rf-reviewer)",
  deployer: "var(--rf-deployer)", legatus: "var(--rf-neutral)",
};

function Icon({ name, size = 12, className = "" }: { name: IconName; size?: number; className?: string }) {
  const Component = ICONS[name];
  return <Component aria-hidden width={size} height={size} strokeWidth={2} className={`shrink-0 ${className}`} />;
}

export function Avatar({ role, size, grey }: { role: Role; size: number; grey?: boolean }) {
  if (role === "you") {
    return (
      <span data-xp-disc="" className={`xp-ink flex items-center justify-center rounded-full bg-brand text-on-brand ${grey ? "xp-away" : ""}`} style={{ width: size, height: size }}>
        <Icon name="user" size={Math.round(size * 0.58)} />
      </span>
    );
  }
  if (role === "legatus") {
    return (
      <span data-xp-disc="" className={`xp-ink xp-legatus flex items-center justify-center rounded-full ${grey ? "xp-off" : ""}`} style={{ width: size, height: size }}>
        <Icon name="legatus" size={Math.round(size * 0.55)} />
      </span>
    );
  }
  return <span className={`xp-ink block ${grey ? "xp-off" : ""}`}><RoleAvatar role={role} size={size} /></span>;
}

function Switch({ on, mini }: { on: boolean; mini?: boolean }) {
  /* A small drawn switch: part of the picture, smaller than the product's control and never beside its label. */
  if (mini) {
    return (
      <span className={`xp-ink block h-3.5 w-6 shrink-0 rounded-full border ${on ? "border-accent bg-accent" : "border-strong bg-well"}`}>
        <span className={`mt-[1px] block h-2.5 w-2.5 rounded-full ${on ? "translate-x-[11px] bg-card" : "translate-x-[1px] bg-muted"}`} />
      </span>
    );
  }
  /* The product's SettingSwitch track and knob (ProjectSettingRow.tsx), drawn, not pressable. */
  return (
    <span className={`xp-ink block h-5 w-9 shrink-0 rounded-full border ${on ? "border-accent bg-accent" : "border-strong bg-well"}`}>
      <span className={`mt-[1px] block h-4 w-4 rounded-full shadow ${on ? "translate-x-[17px] bg-card" : "translate-x-[1px] bg-muted"}`} />
    </span>
  );
}

function Badge({ kind }: { kind: "sun" | "moon" | "check" | "cross" }) {
  const tone = kind === "check" ? "text-success" : kind === "cross" ? "text-warning" : kind === "sun" ? "text-warning" : "text-accent";
  const icon: IconName = kind === "check" ? "check" : kind === "cross" ? "cross" : kind;
  return (
    <span className={`xp-badge absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full border border-border bg-card ${tone}`}>
      <Icon name={icon} size={10} />
    </span>
  );
}

function body(item: Item): ReactNode {
  switch (item.kind) {
    case "actor":
      return (
        <span className={`relative block ${item.asleep ? "xp-asleep" : ""}`} style={{ width: item.size, height: item.size }}>
          <span className="xp-ring block rounded-full" style={{ ["--xp-ring" as string]: ROLE_RING[item.role], boxShadow: item.ring ? `0 0 0 2px var(--color-card), 0 0 0 4px ${ROLE_RING[item.role]}` : undefined }}>
            <Avatar role={item.role} size={item.size} grey={item.grey} />
          </span>
          {item.asleep ? <span className="absolute -right-2.5 -top-2.5 text-label font-semibold leading-none text-secondary">z</span> : null}
          {item.badge ? <Badge kind={item.badge} /> : null}
          {item.label ? (
            <span data-xp-text="" className={`absolute left-1/2 top-full mt-[3px] -translate-x-1/2 whitespace-nowrap leading-[14px] text-secondary ${item.labelSize === "body" ? "text-body" : "text-ui"}`}>{item.label}</span>
          ) : null}
        </span>
      );
    case "chip":
      return (
        <span className="xp-box inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-[6px] border border-border bg-card px-2 text-label font-semibold text-secondary">
          {item.icon ? <Icon name={item.icon} size={12} className="xp-ink" /> : null}
          <span data-xp-text="">{item.text}</span>
          {item.count !== undefined ? (
            <span data-xp-text="" className={`min-w-4 rounded-full px-1 text-center tabular-nums leading-4 ${item.count > 0 ? "bg-accent text-on-brand" : "bg-well text-muted"}`}>{item.count}</span>
          ) : null}
        </span>
      );
    case "card":
      return (
        <span className={`xp-box relative flex flex-col gap-0.5 overflow-hidden rounded-[8px] border border-border bg-card py-1 shadow-sm ${item.compact ? "pl-[6px] pr-[3px]" : "pl-[9px] pr-1.5"}`} style={{ width: item.w }}>
          <span className="xp-ink absolute inset-y-0 left-0 w-[3px] bg-accent" />
          <span data-xp-text="" className="text-label font-semibold leading-[14px] text-primary">{item.text}</span>
          {item.done || item.tag || item.column ? (
            <span className="flex items-center gap-1 text-label leading-[14px] text-muted">
              {item.done ? <Icon name="check" size={11} className="xp-ink text-success" /> : null}
              {item.tag ? <span data-xp-text="" className="font-mono">{item.tag}</span> : null}
              {item.column ? <span data-xp-text="">{item.column}</span> : null}
            </span>
          ) : null}
          {item.dot ? <span className="xp-ink absolute right-1 top-1 h-2 w-2 rounded-full bg-warning" /> : null}
        </span>
      );
    case "bubble":
      return (
        <span className="xp-box inline-flex items-center gap-1.5 whitespace-nowrap rounded-[10px] rounded-bl-[3px] border border-accent/35 bg-accent-soft px-2 py-[3px] text-ui text-primary">
          <Icon name={item.icon ?? "message"} size={12} className="xp-ink text-accent" />
          <span data-xp-text="">{item.text}</span>
        </span>
      );
    case "board":
      return (
        <span className="xp-box grid rounded-[8px] border border-border bg-card/70" style={{ width: item.w, height: item.h, gridTemplateColumns: item.weights ? item.weights.map((w) => `${w}fr`).join(" ") : `repeat(${item.columns.length}, 1fr)` }}>
          {item.columns.map((column, index) => (
            <span key={column} className={`flex justify-center pt-[5px] ${index ? "border-l border-border" : ""}`}>
              <span data-xp-text="" className="whitespace-nowrap text-label font-semibold leading-[14px] text-muted">{column}</span>
            </span>
          ))}
        </span>
      );
    case "mark":
      return (
        <span className={`xp-ink flex items-center justify-center rounded-full ${TONE_SOFT[item.tone]} ${TONE_TEXT[item.tone]}`} style={{ width: item.size ?? 18, height: item.size ?? 18 }}>
          <Icon name={item.icon} size={Math.round((item.size ?? 18) * 0.62)} />
        </span>
      );
    case "label":
      return (
        <span className={`inline-flex items-center gap-1 leading-[14px] ${item.w ? "whitespace-normal" : "whitespace-nowrap"} ${item.strong ? "font-semibold" : ""} ${item.mono ? "font-mono" : ""} ${item.tone === "muted" ? "text-muted" : item.tone && item.tone !== "secondary" ? TONE_TEXT[item.tone] : "text-secondary"} text-label`} style={item.w ? { width: item.w } : undefined}>
          {item.icon ? <Icon name={item.icon} size={11} className="xp-ink" /> : null}
          <span data-xp-text="">{item.text}</span>
        </span>
      );
    case "switch":
      if (item.mini) {
        return (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            {item.disc ? <Avatar role="legatus" size={16} /> : null}
            <Switch on={item.on} mini />
            {item.label ? <span data-xp-text="" className="text-label leading-[14px] text-secondary">{item.label}</span> : null}
          </span>
        );
      }
      return (
        <span className="inline-flex items-center gap-2">
          <Switch on={item.on} />
          {item.label ? <span data-xp-text="" className="text-ui font-semibold leading-[15px] text-primary" style={item.labelW ? { width: item.labelW, display: "block" } : { whiteSpace: "nowrap" }}>{item.label}</span> : null}
        </span>
      );
    case "frame":
      return (
        <span className="xp-box relative block rounded-[10px] border border-dashed border-strong" style={{ width: item.w, height: item.h }}>
          <span className="absolute -bottom-[8px] left-3 inline-flex items-center gap-1 bg-sunken px-1 text-label leading-[14px] text-muted">
            <Icon name="install" size={11} className="xp-ink" />
            <span data-xp-text="">{item.text}</span>
          </span>
        </span>
      );
    case "form":
      return (
        <span className="xp-box flex flex-col gap-[3px] rounded-[8px] border border-border bg-card px-2 py-[5px] shadow-sm" style={{ width: item.w }}>
          <span className="flex items-center gap-1.5">
            <Icon name={item.locked ? "lock" : "form"} size={12} className="xp-ink text-accent" />
            <span data-xp-text="" className="min-w-0 flex-1 text-label font-semibold leading-[14px] text-primary">{item.title}</span>
            {item.locked ? <span data-xp-text="" className="whitespace-nowrap rounded-full bg-well px-1.5 text-label leading-4 text-muted">{item.locked}</span> : null}
          </span>
          {(item.options ?? []).map((option, index) => (
            <span key={option.text} className="flex items-center gap-1.5 pl-[1px]">
              {/* The picked option shows who picked it, in place of its radio. */}
              {item.picked === index && item.signer ? <span data-xp-signer={item.signer} className="-ml-[2px] shrink-0"><Avatar role={item.signer} size={14} /></span> : (
                <span className={`xp-ink flex h-[10px] w-[10px] shrink-0 items-center justify-center rounded-full border ${item.picked === index ? "border-accent bg-accent" : "border-strong"}`}>
                  {item.picked === index ? <span className="h-1 w-1 rounded-full bg-card" /> : null}
                </span>
              )}
              {option.text ? <span data-xp-text="" className={`text-label leading-[14px] ${item.picked === index ? "font-semibold text-primary" : "text-secondary"}`}>{option.text}</span> : null}
              {option.recommended ? <span data-xp-text="" className="whitespace-nowrap rounded-full bg-accent-soft px-1.5 text-label leading-4 text-accent">{option.recommended}</span> : null}
            </span>
          ))}
        </span>
      );
    case "row":
      return (
        <span className="xp-box flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-[6px] border border-border bg-card px-1.5 text-label leading-[14px]" style={{ width: item.w }}>
          <Avatar role={item.signerRole} size={14} />
          <span data-xp-text="" className="tabular-nums text-secondary">{item.time} · {item.project}</span>
          <span data-xp-text="" className="font-semibold text-primary">{item.choice}</span>
          {item.change ? <span data-xp-text="" className={`ml-auto rounded-[4px] px-1 font-semibold text-accent ${item.pressed ? "bg-accent-soft" : ""}`}>{item.change}</span> : null}
        </span>
      );
    case "lane":
      return <span className={`xp-ink block h-1 rounded-full ${item.running ? "xp-running bg-accent" : "bg-strong"}`} style={{ width: item.w }} />;
    case "node":
      return (
        <span className="relative block h-7 w-7">
          <span className="xp-box flex h-7 w-7 items-center justify-center rounded-[8px] border border-border bg-card text-secondary">
            <Icon name={item.icon} size={15} className="xp-ink" />
          </span>
          {item.badge ? <Badge kind="check" /> : null}
          <span data-xp-text="" className={`absolute left-1/2 top-full mt-[3px] -translate-x-1/2 whitespace-nowrap text-ui leading-[14px] text-secondary ${item.mono ? "font-mono" : ""}`}>{item.text}</span>
        </span>
      );
    case "button":
      return (
        <span className={`xp-box inline-flex h-6 items-center whitespace-nowrap rounded-[6px] border px-2 text-label font-semibold ${item.pressed ? "border-accent bg-accent-soft text-accent" : "border-border bg-card text-primary"}`}>
          <span data-xp-text="">{item.text}</span>
        </span>
      );
    case "lanebox":
      return <span className="xp-box block rounded-[10px] border border-dashed border-border" style={{ width: item.w, height: item.h }} />;
  }
}

function itemStyle(item: Item): CSSProperties {
  return { left: item.x, top: item.y, translate: item.anchor === "left" ? "0 -50%" : "-50% -50%" };
}

function arrowPath(arrow: Arrow): { d: string; end: [number, number]; dir: [number, number] } {
  const pts = arrow.pts;
  if (pts.length === 2 && arrow.bend) {
    const [[x1, y1], [x2, y2]] = pts;
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    const len = Math.hypot(x2 - x1, y2 - y1) || 1;
    const cx = mx + (-(y2 - y1) / len) * arrow.bend, cy = my + ((x2 - x1) / len) * arrow.bend;
    return { d: `M${x1},${y1} Q${cx},${cy} ${x2},${y2}`, end: [x2, y2], dir: [x2 - cx, y2 - cy] };
  }
  const [lx, ly] = pts.at(-1)!, [px, py] = pts.at(-2)!;
  return { d: `M${pts.map(([x, y]) => `${x},${y}`).join(" L")}`, end: [lx, ly], dir: [lx - px, ly - py] };
}

/** A bar across the line's end: the reach stops there. */
function bar(end: [number, number], dir: [number, number]) {
  const len = Math.hypot(...dir) || 1;
  const ux = dir[0] / len, uy = dir[1] / len;
  const size = 6;
  return `M${end[0] - uy * size},${end[1] + ux * size} L${end[0] + uy * size},${end[1] - ux * size}`;
}

function head(end: [number, number], dir: [number, number]) {
  const len = Math.hypot(...dir) || 1;
  const ux = dir[0] / len, uy = dir[1] / len;
  const size = 6;
  const bx = end[0] - ux * size, by = end[1] - uy * size;
  return `M${end[0]},${end[1]} L${bx - uy * size * 0.6},${by + ux * size * 0.6} L${bx + uy * size * 0.6},${by - ux * size * 0.6} Z`;
}

/** One layer of items and arrows. */
export function Layer({ scene, width, motion, name }: { scene: Scene; width: number; motion: boolean; name: string }) {
  const items = motion ? scene.items : scene.items.filter((item) => item.until === undefined);
  const arrows = motion ? scene.arrows : scene.arrows.filter((arrow) => arrow.until === undefined);
  /* Regions (the board, the lane, the install frame) lie under the arrows; everything else over them. */
  const ground = (item: Item) => item.kind === "lanebox" || item.kind === "frame" || item.kind === "board";
  const draw = (item: Item) => (
    <div key={item.id} data-xp-item={item.id} data-xp-kind={item.kind} data-xp-quiet={item.quiet ? "" : undefined} className="xp-item absolute" style={itemStyle(item)}>
      {body(item)}
    </div>
  );
  return (
    <div data-xp-layer={name} className="absolute inset-0">
      {items.filter(ground).map(draw)}
      <svg className="pointer-events-none absolute inset-0 overflow-visible" width={width} height={scene.h} aria-hidden>
        {arrows.map((arrow) => {
          const { d, end, dir } = arrowPath(arrow);
          const stroke = TONE_STROKE[arrow.tone ?? "muted"];
          return (
            <g key={arrow.id} data-xp-arrow={arrow.id} data-xp-quiet={arrow.quiet ? "" : undefined} className="xp-arrow" style={{ color: stroke }}>
              <path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={arrow.dashed ? "4 4" : undefined} />
              {arrow.stop ? <path data-xp-head="" d={bar(end, dir)} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" />
                : arrow.head === false ? null : <path data-xp-head="" d={head(end, dir)} fill="currentColor" />}
            </g>
          );
        })}
      </svg>
      {items.filter((item) => !ground(item)).map(draw)}
    </div>
  );
}

const EASE = "cubic-bezier(0.2, 0, 0, 1)";

/** Keyframes that carry an item from its first point to its own place, either straight (from, via) or along a path. */
function travelFrames(item: Item): Keyframe[] | null {
  const at = (p: [number, number]) => `translate(${p[0] - item.x}px, ${p[1] - item.y}px)`;
  if (item.path && item.path.length > 1) {
    const pts = item.path;
    const lengths = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]));
    const total = lengths.reduce((a, b) => a + b, 0) || 1;
    let run = 0;
    return pts.map((p, i) => {
      if (i) run += lengths[i - 1];
      return { transform: at(p), offset: run / total };
    });
  }
  if (!item.from) return null;
  return item.via ? [{ transform: at(item.from) }, { transform: at(item.via) }, { transform: "none" }] : [{ transform: at(item.from) }, { transform: "none" }];
}

/** Starts every movement of a layer; resolves when all of them end. */
export function animateLayer(root: HTMLElement, scene: Scene, previous: Scene | null, mode: { enter: "rise" | "none" }): Promise<unknown> {
  const before = new Map(previous?.items.map((item) => [item.id, item]) ?? []);
  const beforeArrows = new Set(previous?.arrows.map((arrow) => arrow.id) ?? []);
  const running: Animation[] = [];
  for (const item of scene.items) {
    const node = root.querySelector<HTMLElement>(`[data-xp-item="${CSS.escape(item.id)}"]`);
    if (!node) continue;
    const at = item.at ?? 0;
    const travel = item.travel ?? 600;
    const frames = travelFrames(item);
    /* A path ends at its last point: the item's own place is where it stops. */
    if (item.until !== undefined) {
      const total = item.until + 160;
      /* A transient that stands from the first frame (enter "none" at 0) shows at once: no fade from nothing. */
      const atOnce = at === 0 && item.enter === "none";
      running.push(node.animate([
        ...(atOnce ? [{ opacity: 1, offset: 0 }] : [{ opacity: 0, offset: 0 }, { opacity: 0, offset: at / total }, { opacity: 1, offset: Math.min(1, (at + 120) / total) }]),
        { opacity: 1, offset: item.until / total }, { opacity: 0, offset: 1 },
      ], { duration: total, fill: "both" }));
      if (frames) {
        running.push(node.animate(frames, { delay: at, duration: travel, easing: item.path ? "linear" : EASE, fill: "both" }));
      } else if (item.enter === "pop") {
        running.push(node.animate([{ transform: "scale(0.6)" }, { transform: "none" }], { delay: at, duration: 160, easing: EASE, fill: "backwards" }));
      } else if (item.enter === "rise") {
        running.push(node.animate([{ transform: "translateY(8px)" }, { transform: "none" }], { delay: at, duration: 200, easing: EASE, fill: "backwards" }));
      }
      continue;
    }
    const was = before.get(item.id);
    if (!was) {
      const enter = item.enter ?? mode.enter;
      if (frames) {
        running.push(node.animate([{ opacity: 0 }, { opacity: 1 }], { delay: at, duration: 120, fill: "backwards" }));
        running.push(node.animate(frames, { delay: at, duration: travel, easing: EASE, fill: "backwards" }));
      } else if (enter === "rise") {
        running.push(node.animate([{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { delay: at, duration: 200, easing: EASE, fill: "backwards" }));
      } else if (enter === "pop") {
        running.push(node.animate([{ opacity: 0, transform: "scale(0.6)" }, { opacity: 1, transform: "none" }], { delay: at, duration: 160, easing: EASE, fill: "backwards" }));
      } else if (at > 0) {
        running.push(node.animate([{ opacity: 0 }, { opacity: 1 }], { delay: at, duration: 120, fill: "backwards" }));
      }
    } else if (was.x !== item.x || was.y !== item.y) {
      running.push(node.animate([{ transform: `translate(${was.x - item.x}px, ${was.y - item.y}px)` }, { transform: "none" }], { delay: item.moveAt ?? at, duration: travel, easing: EASE, fill: "backwards" }));
    } else if (item.at !== undefined && item.enter === "pop") {
      /* The same item changed state at `at` (a count, a tick): a short pop marks it. */
      running.push(node.animate([{ opacity: 0.2, transform: "scale(0.85)" }, { opacity: 1, transform: "none" }], { delay: at, duration: 200, easing: EASE, fill: "backwards" }));
    }
  }
  for (const arrow of scene.arrows) {
    const group = root.querySelector<SVGGElement>(`[data-xp-arrow="${CSS.escape(arrow.id)}"]`);
    if (!group) continue;
    const line = group.querySelector<SVGPathElement>("path:not([data-xp-head])")!;
    const tip = group.querySelector<SVGPathElement>("[data-xp-head]");
    const at = arrow.at ?? 0;
    const fresh = !beforeArrows.has(arrow.id);
    if (!fresh && arrow.until === undefined) continue;
    if (arrow.dashed) {
      if (arrow.until !== undefined) {
        const total = arrow.until + 200;
        running.push(group.animate([{ opacity: 0, offset: 0 }, { opacity: 0, offset: at / total }, { opacity: 1, offset: Math.min(1, (at + 300) / total) }, { opacity: 1, offset: arrow.until / total }, { opacity: 0, offset: 1 }], { duration: total, fill: "both" }));
      } else running.push(group.animate([{ opacity: 0 }, { opacity: 1 }], { delay: at, duration: 400, fill: "backwards" }));
      continue;
    }
    const length = line.getTotalLength();
    running.push(line.animate([{ strokeDasharray: `${length} ${length}`, strokeDashoffset: length }, { strokeDasharray: `${length} ${length}`, strokeDashoffset: 0 }], { delay: at, duration: 400, easing: EASE, fill: "backwards" }));
    if (tip) running.push(tip.animate([{ opacity: 0 }, { opacity: 1 }], { delay: at + 340, duration: 80, fill: "backwards" }));
    if (arrow.until !== undefined) running.push(group.animate([{ opacity: 1, offset: 0 }, { opacity: 1, offset: arrow.until / (arrow.until + 200) }, { opacity: 0, offset: 1 }], { duration: arrow.until + 200, fill: "forwards" }));
  }
  return Promise.allSettled(running.map((animation) => animation.finished));
}

/** The stage: draws the scene, and on each change plays the movement into it. */
export function Stage({ scene, width, motion, variant, slideKey, restart, onSettled }: {
  scene: Scene; width: number; motion: boolean; variant: 1 | 2; slideKey: string; restart: number; onSettled: (key: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef<{ scene: Scene; key: string; restart: number } | null>(null);
  useLayoutEffect(() => {
    const node = root.current!;
    for (const animation of node.getAnimations({ subtree: true })) animation.cancel();
    /* A restart (autoplay starting, Play again) draws its first slide from an empty stage. */
    const before = previous.current?.restart === restart ? previous.current : null;
    previous.current = { scene, key: slideKey, restart };
    if (!motion) { onSettled(slideKey); return; }
    const layer = node.querySelector<HTMLElement>("[data-xp-layer=main]")!;
    const movement: Promise<unknown>[] = [];
    if (variant === 2 && before && before.key !== slideKey) {
      /* Scene by scene: the new scene arrives from 24 px to the right (design §6, variant 2). */
      movement.push(layer.animate([{ opacity: 0, transform: "translateX(24px)" }, { opacity: 1, transform: "none" }], { duration: 320, easing: EASE, fill: "backwards" }).finished.catch(() => null));
      movement.push(animateLayer(layer, scene, null, { enter: "none" }));
    } else {
      movement.push(animateLayer(layer, scene, before?.scene ?? null, { enter: "rise" }));
    }
    const dock = node.querySelector<HTMLElement>("[data-xp-layer=dock]");
    if (dock && scene.dock) {
      const was = before?.scene.dock ? { items: before.scene.dock, arrows: [], h: scene.h } : null;
      movement.push(animateLayer(dock, { items: scene.dock, arrows: [], h: scene.h }, was, { enter: "rise" }));
    }
    let live = true;
    void Promise.all(movement).then(() => { if (live) onSettled(slideKey); });
    return () => { live = false; };
  }, [scene, slideKey, restart, motion, variant, onSettled]);
  return (
    <div ref={root} data-xp-stage="" aria-hidden className="relative mx-auto overflow-hidden rounded-[8px] bg-sunken" style={{ width, height: scene.h }}>
      <Layer scene={scene} width={width} motion={motion} name="main" />
      {scene.dock ? <Layer scene={{ items: scene.dock, arrows: [], h: scene.h }} width={width} motion={motion} name="dock" /> : null}
    </div>
  );
}
