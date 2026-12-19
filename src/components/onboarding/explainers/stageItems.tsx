import { type CSSProperties, type ReactNode } from "react";
import { Check, Clock, GitBranch, ListTodo, MessageSquare, Moon, Search, SendHorizontal, Server, User, X } from "lucide-react";

import { RoleAvatar } from "@/components/brand/RoleAvatar";

import { bar, chevron, sample } from "./paths";
import { TONE_STROKE, type Face, type Item, type Paper, type RowState, type Scene, type Timed, type Tone } from "./scene";

/*
 * The stage's drawings (design §4.2–§4.5, §7.1): every word, line, node and
 * paper is drawn live in the page's own tokens, and the characters are the
 * product's RoleAvatar, so a costume that changes changes here too.
 */

const TONE_TEXT: Record<Tone, string> = { accent: "text-accent", success: "text-success", warning: "text-warning", muted: "text-muted" };

/** Timing attributes for an element inside an item. */
const timed = (t: Timed = {}) => ({ "data-xp-at": t.at, "data-xp-until": t.until });

/** Text that types itself, one character every 35 ms from `at` (design §4.9). */
function Typed({ text, at }: { text: string; at?: number }) {
  if (at === undefined) return <>{text}</>;
  return <span data-xp-type-at={at}>{[...text].map((ch, i) => <span key={i} data-xp-ch="">{ch}</span>)}</span>;
}

/** A character: the product's RoleAvatar in a disc, or the person as an outline icon. */
function FaceDisc({ face, size, away, off, ring = true }: { face: Face; size: number; away?: boolean; off?: boolean; ring?: boolean }) {
  const look = away ? "xp-away" : off ? "xp-off" : "";
  return (
    <span data-xp-disc={face} className={`xp-ink xp-disc relative flex shrink-0 items-center justify-center overflow-hidden rounded-full ${ring ? "xp-disc-ring border bg-raised" : ""} ${look}`} style={{ width: size, height: size }}>
      {face === "you"
        ? <User aria-hidden width={Math.round(size * 0.5)} height={Math.round(size * 0.5)} strokeWidth={1.75} className="text-brand" />
        : <RoleAvatar role={face} size={Math.round(size * (ring ? 0.86 : 1))} className="xp-face" />}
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
      <circle cx={r} cy={r} r={r - 0.5} fill="var(--color-board)" stroke="var(--xp-rim)" />
      <path d={ticks} stroke="var(--color-muted)" strokeWidth={0.75} />
      <g className="xp-arc" style={{ transformOrigin: `${r}px ${r}px` }}>
        <path d={arc(-60, 60)} fill="none" stroke="var(--color-accent)" strokeWidth={2.5} strokeLinecap="round" />
      </g>
    </svg>
  );
}

function Name({ text, at, w, sub = false, until }: { text: string; at: string; w?: number; sub?: boolean; until?: number }) {
  const place: Record<string, string> = sub && at === "right" ? { right: "left-full bottom-1/2 ml-3 mb-[1px]" } : {
    below: "left-1/2 top-full mt-1.5 -translate-x-1/2 text-center",
    above: "left-1/2 bottom-full mb-1.5 -translate-x-1/2 text-center",
    left: "right-full top-1/2 mr-2 -translate-y-1/2 text-right",
    right: "left-full top-1/2 ml-2 -translate-y-1/2",
    "below-left": "right-1/2 top-full mt-1.5 mr-2 text-right",
  };
  return (
    <span data-xp-text="" data-xp-until={until} className={`absolute leading-[16px] text-body font-semibold text-brand ${w ? "" : "whitespace-nowrap"} ${place[at]}`} style={w ? { width: w } : undefined}>{text}</span>
  );
}

function Sub({ text, at, w, shownAt, tone = "text-secondary" }: { text: string; at: string; w?: number; shownAt?: number; tone?: string }) {
  const place = at === "right" ? "left-full top-1/2 ml-3 mt-[1px]" : "left-1/2 top-full mt-[24px] -translate-x-1/2 text-center";
  return <span data-xp-text="" data-xp-at={shownAt} className={`absolute text-label leading-[14px] ${tone} ${w ? "" : "whitespace-nowrap"} ${place}`} style={w ? { width: w } : undefined}>{text}</span>;
}

/** The product's switch track and knob (ProjectSettingRow.tsx), drawn: part of the picture, never pressable. */
function DrawnSwitch({ on, flipAt, tone = "stage" }: { on: boolean; flipAt?: number; tone?: "stage" | "paper" }) {
  const track = (state: boolean) => state
    ? "border-accent bg-accent"
    : tone === "paper" ? "xp-paper-off" : "border-strong bg-well";
  /* On: the product's knob is the card surface (MergeOnReviewRow.tsx). */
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
            <span className={`flex ${body.stacked ? "flex-col" : "items-center gap-x-2.5"}`} data-xp-line="">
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
      /* The sheet is as tall as the characters it covers: the report's lines spread over it, the switch at its foot. */
      return (
        <span className="flex h-full flex-col gap-1.5">
          <span className="flex items-center gap-1.5" data-xp-line="">
            <FaceDisc face="orchestrator" size={16} ring={false} />
            <span data-xp-text="" className="xp-paper-soft text-label leading-[14px]">{body.head}</span>
          </span>
          <span className="xp-paper-rule block h-px" data-xp-line="" />
          <span className="flex flex-1 flex-col justify-evenly">
            <span data-xp-text="" data-xp-line="" className="text-title font-semibold leading-[19px]">{body.title}</span>
            <span data-xp-text="" data-xp-line="" className="xp-paper-success text-ui font-semibold leading-[16px]">{body.line}</span>
            <span data-xp-line="" {...timed({ at: body.linkAt })} className="flex items-center gap-1">
              <GitBranch aria-hidden width={12} height={12} className="xp-paper-link shrink-0" />
              <span data-xp-text="" className="xp-paper-link text-ui font-semibold leading-[16px] underline underline-offset-2">{body.link}</span>
            </span>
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
            {item.icon === "server"
              ? <Server aria-hidden width={22} height={22} strokeWidth={1.75} className="text-brand" />
              : <ListTodo aria-hidden width={22} height={22} strokeWidth={1.75} className="text-brand" />}
          </span>
          <Name text={item.name} at={item.nameAt ?? "below"} sub={Boolean(item.sub)} />
          {item.sub ? <Sub text={item.sub} at={item.nameAt ?? "below"} shownAt={item.subAt} tone="font-semibold text-success" /> : null}
        </span>
      );
    case "clock":
      return (
        <span className="relative block h-8 w-8">
          <span data-xp-fx={item.fx} className="xp-ink xp-square flex h-8 w-8 items-center justify-center rounded-full border">
            <Clock aria-hidden width={16} height={16} strokeWidth={2} className="text-accent" />
          </span>
          <Name text={item.name} at={item.nameAt ?? "right"} />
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
            <circle cx={r} cy={r} r={39} fill="var(--color-board)" stroke="var(--xp-rim)" strokeWidth={2} />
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
        ? <Check {...timed({ at: item.checkAt || undefined })} aria-hidden width={14} height={14} className="xp-ink relative shrink-0 text-success" />
        : null;
      const column = (text: string, state: RowState, t?: Timed) => (
        <span {...timed(t)} className="col-start-1 row-start-1 flex items-center gap-1">
          <span className={`xp-ink block h-[7px] w-[7px] shrink-0 rounded-full ${dot(state)}`} />
          <span data-xp-text="" className="whitespace-nowrap text-label leading-[14px] text-secondary">{text}</span>
          {/* The ✓ follows the column word, so it never meets a long title. */}
          {check}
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
            <span className="xp-paper-content block h-full" data-xp-fx={item.blankAt !== undefined ? `blank:${item.blankAt}` : undefined}>{paperBody(item.body)}</span>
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
