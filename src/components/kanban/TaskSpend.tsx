"use client";

import { useEffect, useId, useReducer, useRef, useState } from "react";

import { intlLocale } from "@/components/activity/format";
import { compact, modelName } from "@/components/activity/tokenParts";
import { EngineMark } from "@/components/EngineMark";
import { PLACEMENT_PENDING, TooltipBubble, type BubblePosition } from "@/components/TooltipBubble";
import type { TaskSpendProvider, TaskSpendSummary } from "@/lib/activity/taskLimitSpendTypes";
import { PRICE_TABLE_DATE } from "@/lib/activity/tokenPrices";
import { ENGINE_MODELS } from "@/lib/agent/models";
import { dateTimeFormatter } from "@/lib/dateTimeFormatter";
import { useLocale, type Locale, type TFunction } from "@/lib/i18n";

import { nativeSubagentsLabel, NativeSubagentsPopover, useNativeSubagents, workingSubagentEngines, type AgentRef } from "./NativeSubagents";
import { COMPACT_SUFFIX, clearOf, coversNothingForbidden, inGap, rankSpendPlacement, scrollOffsets, scrollersOf, settleSpendPlacement, spendCandidates, spendGaps, spendRanker, windowTextScanner, type Box, type SpendGap, type SpendKind, type SpendRanker, type WindowTextBoxes } from "./spendPopoverPlacement";
import { useTaskSpend } from "./taskSpendSummaries";

/** The bubble's compact arrangement (the providers side by side) is a data attribute the stylesheet reads; the placement sets it while it measures. */
function setCompact(bubble: HTMLElement, compact: boolean) {
  if (compact) bubble.dataset.spendCompact = "";
  else delete bubble.dataset.spendCompact;
}

type MousePosition = { x: number; y: number };
const atPosition = (point: MousePosition | null, event: { clientX: number; clientY: number }) =>
  !!point && Math.hypot(event.clientX - point.x, event.clientY - point.y) < 3;
// When placement scrolls one badge away, another badge can land under the
// stationary mouse. Only the badge that caused the scroll owns that hover.
let displacedHover: MousePosition | null = null;

const ENGINE_NAME = { claude: "Claude", codex: "Codex" } as const;

/** How long one of the tasks that work out where the bubble opens may hold the page, in milliseconds: the ranking stops at it and goes on in the next task, and the scroller search takes no step that would end past it. A task past 50 ms is one a person feels. */
export const SPEND_TASK_BUDGET_MS = 25;
/** The longest a single step of the scroller search may take, in milliseconds: a task takes one such step even past its budget, and a step any longer ends the search, so no task of it reaches 50 ms. */
export const SPEND_STEP_LIMIT_MS = 40;
/** The User Timing name each placement of the bubble is measured under, so a profile or a test can tell its cost from the rest of the page's. */
export const SPEND_PLACEMENT_MEASURE = "delegatus:spend-popover-placement";

/** Run one placement under its User Timing label. The entry reaches the observers that watch for it and is cleared at once, so the page's timeline does not grow with each opening. */
function timedPlacement<T>(place: () => T): T {
  const start = performance.now();
  try {
    return place();
  } finally {
    try {
      performance.measure(SPEND_PLACEMENT_MEASURE, { start, end: performance.now() });
      performance.clearMeasures(SPEND_PLACEMENT_MEASURE);
    } catch { /* a runtime without User Timing places the bubble all the same */ }
  }
}

/** What a screen reader hears for the marks: one clause per provider. */
export function taskSpendAria(t: TFunction, summary: TaskSpendSummary, locale: Locale): string {
  const parts = summary.providers.map(provider => t("taskSpend.aria.tokens", {
    engine: ENGINE_NAME[provider.engine], tokens: compact(provider.tokens, locale),
  }));
  return t("taskSpend.aria", { parts: parts.join(", ") });
}

const NO_ENGINES: ReadonlySet<string> = new Set();
const NO_AGENTS: readonly AgentRef[] = [];

/** One mark per engine with its tokens. An engine whose subagents are there before any of its tokens are counted shows its mark alone; one with subagents at work wears the working dot. */
function Marks({ summary, engines = NO_ENGINES, working = NO_ENGINES }: { summary: TaskSpendSummary | null; engines?: ReadonlySet<string>; working?: ReadonlySet<string> }) {
  const { locale } = useLocale();
  const counted = summary?.providers ?? [];
  const marks: { engine: string; tokens: number | null }[] = [
    ...counted.map(provider => ({ engine: provider.engine, tokens: provider.tokens })),
    ...[...engines].filter(engine => !counted.some(provider => provider.engine === engine)).map(engine => ({ engine, tokens: null })),
  ];
  return marks.map(mark => (
    <span key={mark.engine} className="spend-p" data-engine={mark.engine} data-working={working.has(mark.engine) ? "" : undefined}>
      <EngineMark engine={mark.engine} size={12} />
      {mark.tokens === null ? null : <span className="spend-n">{compact(mark.tokens, locale)}</span>}
    </span>
  ));
}

function SpendProvider({ provider }: { provider: TaskSpendProvider }) {
  const { t, locale } = useLocale();
  const dollars = new Intl.NumberFormat(intlLocale(locale), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const price = (usd: number | null, partial: boolean) => {
    if (usd === null) return t("taskSpend.noApi");
    const value = usd > 0 && usd < 0.01 ? `<$${dollars.format(0.01)}` : `≈$${dollars.format(usd)}`;
    return partial ? t("taskSpend.partialApi", { value }) : value;
  };
  const tokens = (n: number) => t("taskSpend.tokens", { tokens: compact(n, locale) });
  const label = (id: string, priced = false) =>
    priced || provider.engine === "claude" || ENGINE_MODELS.codex.some(option => option.id === id)
      ? modelName(id, provider.engine, t) : id;
  const models = provider.models ?? [];
  const single = models.length === 1 && models[0].tokens === provider.tokens;
  const missing = provider.tokens - models.reduce((sum, m) => sum + m.tokens, 0);
  return (
    <span className="pop-block" data-spend-provider={provider.engine}>
      <span className="pop-row">
        <EngineMark engine={provider.engine} size={12} />
        <span className="pop-main">
          <b>{ENGINE_NAME[provider.engine]}</b>{" "}{tokens(provider.tokens)} ·{" "}
          <span className="spend-unit">{price(provider.apiUsd, provider.apiPricedTokens < provider.tokens)}</span>
        </span>
      </span>
      {models.map(m => (
        <span key={m.model} className="pop-sub meter-note" data-spend-model={m.model}>
          <span className="model-id">{label(m.model, m.apiUsd !== null)}</span>
          {single ? null : <> · {tokens(m.tokens)} · {price(m.apiUsd, m.apiPricedTokens < m.tokens)}</>}
          {m.apiUsd !== null && m.apiPricedTokens < m.tokens
            ? <> · {t("taskSpend.unpriced", { tokens: compact(m.tokens - m.apiPricedTokens, locale) })}</> : null}
        </span>
      ))}
      {missing > 0 && models.length > 0 ? <span className="pop-sub meter-note">
        {t("taskSpend.other", { tokens: compact(missing, locale) })}
      </span> : null}
      {!models.length && provider.unpricedTokens > 0 ? <span className="pop-sub meter-note">
        {provider.apiUsd !== null ? t("taskSpend.unpriced", { tokens: compact(provider.unpricedTokens, locale) }) : null}
        {provider.unpricedModels.length ? " " + provider.unpricedModels.map(id => label(id)).join(", ") : null}
      </span> : null}
      {provider.floor ? <span className="pop-sub meter-note pop-warn">{t("taskSpend.floor.before-counting")}</span> : null}
      {provider.issues.includes("historicalPriceCoverage")
        ? <span className="pop-sub meter-note">{t("taskSpend.issue.historicalPriceCoverage")}</span> : null}
    </span>
  );
}

function SpendTitle({ summary }: { summary: TaskSpendSummary }) {
  const { t, locale } = useLocale();
  const tokens = summary.providers.reduce((sum, p) => sum + p.tokens, 0);
  return (
    <>
      {t("taskSpend.title")}
      {summary.providers.length > 1 ? <span className="pop-total"> · {t("taskSpend.tokens", { tokens: compact(tokens, locale) })}</span> : null}
    </>
  );
}

/** Desktop and phone use one explanation for all engines. */
function SpendLines({ summary }: { summary: TaskSpendSummary }) {
  const { t, locale } = useLocale();
  const date = dateTimeFormatter(intlLocale(locale), "UTC", { day: "numeric", month: "short", year: "numeric" })
    .format(new Date(PRICE_TABLE_DATE));
  return (
    <>
      {summary.providers.map(provider => <SpendProvider key={provider.engine} provider={provider}/>)}
      <span className="pop-note">{t("taskSpend.comparison", { date })}</span>
    </>
  );
}

/**
 * The marks at the end of a card's state line. On the desktop card they open
 * the popover by mouse hover, keyboard focus or tap, as the state dot does; on the phone's
 * card face, which is one button, they are passive and the task screen lists
 * the numbers. A task with no counted work draws nothing.
 *
 * `agents` are the conversations the card holds. When one of them started
 * subagents with its engine's own tool, a press opens their list with the same
 * numbers under it, and the hover bubble says so.
 */
export function TaskSpendMarks({ taskId, interactive, agents = NO_AGENTS }: { taskId: string | null; interactive: boolean; agents?: readonly AgentRef[] }) {
  const { t, locale } = useLocale();
  const counted = useTaskSpend(taskId);
  const summary = counted?.providers.length ? counted : null;
  const families = useNativeSubagents(agents);
  const [list, setList] = useState<HTMLElement | null>(null);
  /** Set while the closing list hands focus back: the bubble does not answer that focus. */
  const returning = useRef(false);
  const ref = useRef<HTMLSpanElement>(null);
  const pressed = useRef(false);
  const kind = useRef<SpendKind | null>(null);
  /** The gaps the chosen place was fitted to; empty while it is one of the standard places. */
  const gaps = useRef<SpendGap[]>([]);
  const ownText = useRef<{ card: Box; boxes: Box[] } | null>(null);
  /** Set when the placement scrolled the card to make room: the marks have moved from under a stationary mouse, which the browser reports as a leave. */
  const scrolled = useRef(false);
  const pointerAt = useRef<MousePosition | null>(null);
  const deferredHover = useRef(false);
  /** Set while the bubble stands open because the mouse came over the marks: the first click then keeps it, as a person clicking what they already see expects, and the next one closes it. */
  const hoverOpened = useRef(false);
  /** The task that chooses the bubble's place from the window as an opening found it; cleared when it runs, is replaced or the bubble closes. */
  const choosing = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Set while that work searches the scrollers: the scrolls are its own, and the measures they cause leave it to finish. */
  const searching = useRef(false);
  /** A render after the choice, so the bubble is placed with it. */
  const [, placed] = useReducer((count: number) => count + 1, 0);
  const bubbleId = useId();
  const [open, setOpen] = useState(false);
  /** A pointer event at the spot where the mouse came in: the browser's report of content moving under it, not a movement of the mouse. */
  const standing = (event: { clientX: number; clientY: number }) => atPosition(pointerAt.current, event);
  const hover = (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse" || open || list) return;
    deferredHover.current = atPosition(displacedHover, event);
    if (deferredHover.current) return;
    pointerAt.current = { x: event.clientX, y: event.clientY };
    hoverOpened.current = true;
    setOpen(true);
  };
  useEffect(() => {
    if (!open) {
      pointerAt.current = null;
      kind.current = null; gaps.current = []; ownText.current = null; scrolled.current = false; hoverOpened.current = false;
      return;
    }
    const away = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    /* A scroll that made room leaves the mouse over something else and no leave to wait for: the first real move off the marks closes it. */
    const moved = (event: PointerEvent) => {
      if (scrolled.current && event.pointerType === "mouse" && !standing(event) && !ref.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("pointermove", moved, true);
    return () => {
      if (displacedHover === pointerAt.current) displacedHover = null;
      document.removeEventListener("pointerdown", away, true); document.removeEventListener("pointermove", moved, true);
      /* Closed or gone: a choice still to come has no bubble to place. */
      if (choosing.current) clearTimeout(choosing.current);
      choosing.current = null;
      searching.current = false;
    };
  }, [open]);
  if (!summary && !families.length) return null;
  const subagents = families.length ? nativeSubagentsLabel(t, families) : null;
  const label = [summary ? taskSpendAria(t, summary, locale) : null, subagents].filter(Boolean).join(". ");
  const toggle = () => {
    if (!subagents) { setOpen((value) => !value); return; }
    setOpen(false);
    setList((current) => (current ? null : ref.current));
  };
  /** Where the bubble opens on a board card; null off the board, where the bubble's own placement above or below the marks stands. */
  const placeOnCard = (bubble: HTMLElement): BubblePosition | null | typeof PLACEMENT_PENDING => {
    const card = ref.current?.closest<HTMLElement>("[data-kanban-card]");
    if (!card) return null;
    /* The bubble's size at a width does not change while it is placed, a scroll included: it is measured once per width, so a step of the search below lays nothing out again. */
    const sizes = new Map<string, { width: number; height: number }>();
    /** The board, the seat and the bubble's places as they stand now. */
    const read = (fitted: SpendGap[] = gaps.current) => {
      const anchor = ref.current!.getBoundingClientRect();
      const board = card.closest<HTMLElement>("[data-kanban-board]")?.getBoundingClientRect();
      const seat = [...document.querySelectorAll<HTMLElement>("[data-kanban-seat]")].map(el => el.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0);
      const input = {
        viewport: { width: window.innerWidth, height: window.innerHeight }, card: card.getBoundingClientRect(), anchor,
        bounds: board, avoid: seat.filter(box => box.bottom <= anchor.top + 1 || box.top >= anchor.bottom - 1),
        /* Two providers can stand side by side; one has nothing to rearrange. */
        compactable: (summary?.providers.length ?? 0) > 1, gaps: fitted,
      };
      const sizeAt = (maxWidth: number, compact = false) => {
        const key = `${compact ? 1 : 0}:${maxWidth}`;
        let size = sizes.get(key);
        if (size) return size;
        setCompact(bubble, compact);
        bubble.style.maxWidth = `${maxWidth}px`;
        const box = bubble.getBoundingClientRect();
        size = { width: box.width, height: box.height };
        sizes.set(key, size);
        return size;
      };
      const candidates = spendCandidates(input, sizeAt);
      const outer = {
        left: Math.max(8, board?.left ?? 8), top: Math.max(8, board?.top ?? 8),
        right: Math.min(input.viewport.width - 8, board?.right ?? Infinity), bottom: Math.min(input.viewport.height - 8, board?.bottom ?? Infinity),
      };
      return { input, anchor, candidates, frame: { card: input.card, area: clearOf(outer, anchor, input.avoid) }, seats: seat.length };
    };
    /** The covered text is measured once per opening; a scroll or resize keeps that choice. */
    const choose = (readText: () => WindowTextBoxes) => {
      const view = read();
      const text = readText();
      return { view, text, ranked: rankSpendPlacement(view.candidates, { ...text, anchor: view.anchor, keepOut: view.input.avoid }, view.frame) };
    };
    if (!kind.current) {
      /* An opening works its place out over a few tasks after its own, each short however many cards the board holds, and
         keeps the bubble hidden until the last. The opening reads nothing, so the layout its new bubble needs is not forced
         inside it; the next tasks walk the window's structure, each stopping at its budget; the one after them reads the board,
         the seat, the bubble's sizes and the window's text together, so they agree;
         the ones after it rank the places, each stopping at its budget; when nothing in the window is clean, one more fits the
         compact bubble to the gaps above the card, and the last ones search the scrollers. A measure before the search (a render, a scroll) starts the work over against the window as it
         now stands; one during the search comes from the search's own scrolls and leaves it to finish. */
      if (choosing.current) {
        if (searching.current) return PLACEMENT_PENDING;
        clearTimeout(choosing.current);
      }
      searching.current = false;
      const later = (work: () => void) => {
        choosing.current = setTimeout(() => {
          choosing.current = null;
          if (ref.current?.isConnected && bubble.isConnected) timedPlacement(work);
        }, 0);
      };
      type Chosen = { view: ReturnType<typeof read>; text: WindowTextBoxes; ranked: ReturnType<SpendRanker["best"]> };
      let view: Chosen["view"] | null = null;
      /* What a step of the search repeats: one measuring of the window's text and one ranking. The document's structure and the bubble's sizes are read once. */
      let measuring = 0;
      let readText: (() => WindowTextBoxes) | null = null;
      let text: WindowTextBoxes | null = null;
      let ranker: SpendRanker | null = null;
      let ranking = 0;
      const done = (chosen: Chosen) => {
        searching.current = false;
        kind.current = chosen.ranked?.candidate.kind ?? "over";
        ownText.current = { card: chosen.view.input.card, boxes: [...chosen.text.own, ...chosen.text.ownTitle, ...chosen.text.ownState] };
        placed();
      };
      /* Nothing in the window avoids everything that must stay clear (a band between the seat and the window's edge, with the tab row and the card's own title in it):
         move what the card stands in by a few pixels, the smallest first, until a place does, and keep the first that works; none, and the card goes back.
         A step moves a scroller, reads the window, ranks every place and puts the scroller back, all in one task, so the page never paints a step.
         A task takes the steps that fit its budget, at least one, and the next goes on; a step that alone would take longer than SPEND_STEP_LIMIT_MS
         ends the search, and the best place without a scroll stands. */
      const search = (first: Chosen) => {
        const steps = scrollersOf(card).flatMap(scroller => scrollOffsets().map(by => ({ scroller, by })));
        const from = new Map(steps.map(({ scroller }) => [scroller, scroller.scrollTop]));
        /* A scroller at its end reaches the same offset from several steps: it is tried once. */
        const reached = new Map([...from].map(([scroller, top]) => [scroller, new Set([Math.round(top)])]));
        /* A step costs about what the first measuring and ranking did. */
        let step = measuring + ranking;
        let next = 0;
        searching.current = true;
        const go = () => {
          const deadline = performance.now() + SPEND_TASK_BUDGET_MS;
          /* A scroller that moved between two tasks (a person scrolling, the browser anchoring the scroll while cards above
             take their height) is tried from where it now stands, and put back there: the search never undoes that move. */
          for (const [scroller, top] of from) {
            if (Math.abs(scroller.scrollTop - top) <= 0.5) continue;
            from.set(scroller, scroller.scrollTop);
            reached.set(scroller, new Set([Math.round(scroller.scrollTop)]));
          }
          let taken = 0;
          while (next < steps.length) {
            if (performance.now() + step > deadline) {
              if (taken) return later(go);
              if (step > SPEND_STEP_LIMIT_MS) return done(first);
            }
            const { scroller, by } = steps[next]!;
            next += 1;
            const back = from.get(scroller)!;
            const stepStarted = performance.now();
            scroller.scrollTop = back + by;
            const landed = Math.round(scroller.scrollTop);
            if (reached.get(scroller)!.has(landed)) { scroller.scrollTop = back; continue; }
            reached.get(scroller)!.add(landed);
            taken += 1;
            const moved = choose(readText!);
            /* The marks stay in view, whole and not under the seat, so the bubble still belongs to what is on screen. */
            const marks = moved.view.anchor;
            const top = document.elementFromPoint(marks.left + marks.width / 2, marks.top + marks.height / 2);
            if (moved.ranked && moved.view.seats === moved.view.input.avoid.length && top && ref.current?.contains(top) && coversNothingForbidden(moved.ranked.score)) {
              scrolled.current = true;
              if (pointerAt.current) displacedHover = pointerAt.current;
              return done(moved);
            }
            scroller.scrollTop = back;
            step = performance.now() - stepStarted;
          }
          done(first);
        };
        go();
      };
      /* The compact bubble at the exact width of a gap the controls above the card leave: a clean place there needs no scroll. */
      const fit = (first: Chosen) => {
        const { ownTitle, ownState, controls, headerControls, chrome } = first.text;
        const found = spendGaps(first.view.candidates, [...ownTitle, ...ownState, ...controls, ...headerControls, ...chrome], first.view.frame);
        if (found.length) {
          const fitted = read(found);
          const ranked = rankSpendPlacement(fitted.candidates.filter(c => inGap(c.kind)), { ...first.text, anchor: fitted.anchor, keepOut: fitted.input.avoid }, fitted.frame);
          if (ranked && coversNothingForbidden(ranked.score)) {
            gaps.current = found;
            return done({ view: fitted, text: first.text, ranked });
          }
        }
        if (scrollersOf(card).length) later(() => search(first));
        else done(first);
      };
      const rank = () => {
        const started = performance.now();
        const finished = ranker!.run(started + SPEND_TASK_BUDGET_MS);
        ranking += performance.now() - started;
        if (!finished) return later(rank);
        const chosen = { view: view!, text: text!, ranked: ranker!.best() };
        if (chosen.ranked && !coversNothingForbidden(chosen.ranked.score)) later(() => fit(chosen));
        else done(chosen);
      };
      /* The window's structure is walked first, in tasks that each stop at the budget: on a busy page the whole walk took
         up to 50 ms, and in the task that also measured, the first of an opening was the longest. The measuring comes after,
         in a task of its own, so the board, the seat, the bubble's sizes and the window's text are read together. */
      const scanner = windowTextScanner(card, bubble, undefined, ref.current ?? undefined);
      const scan = () => {
        if (!scanner.scan(performance.now() + SPEND_TASK_BUDGET_MS)) return later(scan);
        later(() => {
          view = read();
          readText = scanner.read;
          const measured = performance.now();
          text = readText();
          measuring = performance.now() - measured;
          ranker = spendRanker(view.candidates, { ...text, anchor: view.anchor, keepOut: view.input.avoid }, view.frame);
          later(rank);
        });
      };
      later(scan);
      return PLACEMENT_PENDING;
    }
    const { input, candidates, frame } = read();
    const raw = candidates.find(c => c.kind === kind.current) ?? candidates[0];
    if (!raw) return null;
    /* The card's own text moves with the card: the lines it cut when the choice was made are cut again from the card's box now. */
    const measured = ownText.current;
    const shift = measured ? { x: input.card.left - measured.card.left, y: input.card.top - measured.card.top } : { x: 0, y: 0 };
    const lines = (measured?.boxes ?? []).map(b => ({ left: b.left + shift.x, right: b.right + shift.x, top: b.top + shift.y, bottom: b.bottom + shift.y }));
    const chosen = settleSpendPlacement(raw, lines, frame);
    setCompact(bubble, raw.kind.endsWith(COMPACT_SUFFIX));
    bubble.style.maxWidth = `${chosen.maxWidth}px`;
    const widened = chosen.width > raw.width + 0.5 ? chosen.width : undefined;
    const taller = chosen.height > raw.height + 0.5 ? chosen.height : undefined;
    if (widened) bubble.style.width = `${widened}px`;
    if (taller) bubble.style.minHeight = `${taller}px`;
    return { left: chosen.left, top: chosen.top, maxWidth: Math.max(chosen.maxWidth, chosen.width), width: widened, minHeight: taller };
  };
  if (!interactive) return <span className="spend" data-spend={taskId} aria-hidden><Marks summary={summary} /></span>;
  const engines = new Set(families.map(family => family.engine));
  return (
    <>
      <span
        ref={ref}
        className="spend"
        data-spend={taskId ?? ""}
        data-native-subagents={subagents ? families.reduce((sum, family) => sum + family.subagents.length, 0) : undefined}
        role="button"
        tabIndex={0}
        aria-label={label}
        aria-haspopup={subagents ? "dialog" : undefined}
        aria-expanded={subagents ? list !== null : open}
        aria-describedby={open ? bubbleId : undefined}
        /* A mouse opens it by hovering, and its first click keeps what the hover opened; a tap focuses and clicks it, so only the click toggles it. */
        onPointerEnter={hover}
        onPointerMove={(event) => { if (deferredHover.current) hover(event); }}
        onPointerLeave={(event) => { if (event.pointerType === "mouse" && !(scrolled.current && standing(event))) setOpen(false); }}
        onPointerDown={() => { deferredHover.current = false; pressed.current = true; }}
        /* A window opened from the list hands focus back when it closes; after a mouse click that is not the keyboard's arrival, so no bubble answers it. */
        onFocus={(event) => { if (!pressed.current && !returning.current && !(subagents && !event.currentTarget.matches(":focus-visible"))) setOpen(true); }}
        onBlur={() => { pressed.current = false; setOpen(false); }}
        onClick={(event) => {
          event.stopPropagation();
          pressed.current = false;
          if (subagents) toggle();
          else if (hoverOpened.current) { hoverOpened.current = false; setOpen(true); } else setOpen((value) => !value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.stopPropagation(); setOpen(false); }
          else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); toggle(); }
        }}
      >
        <Marks summary={summary} engines={engines} working={workingSubagentEngines(families)} />
        {open ? (
          <TooltipBubble id={bubbleId} anchorRef={ref} side="top" align="right" className="card-state-pop spend-pop"
            place={(bubble) => timedPlacement(() => placeOnCard(bubble))}>
            <span data-spend-pop={taskId ?? ""}>
              {summary ? <><span className="pop-title"><SpendTitle summary={summary} /></span><SpendLines summary={summary} /></> : null}
              {subagents ? <span className="pop-note" data-native-subagents-hint="">{t("nativeSubagents.hint", { label: subagents })}</span> : null}
            </span>
          </TooltipBubble>
        ) : null}
      </span>
      {list && subagents ? (
        <NativeSubagentsPopover
          anchor={list}
          families={families}
          onClose={(refocus) => {
            setList(null);
            if (!refocus || !list.isConnected) return;
            returning.current = true;
            list.focus();
            returning.current = false;
          }}
        >
          {summary ? (
            <div className="spend-pop" data-spend-pop={taskId ?? ""}>
              <span className="pop-title"><SpendTitle summary={summary} /></span>
              <SpendLines summary={summary} />
            </div>
          ) : null}
        </NativeSubagentsPopover>
      ) : null}
    </>
  );
}

/** The phone card face reads its spend into the face's one label. */
export function useTaskSpendLabel(taskId: string | null): string | null {
  const { t, locale } = useLocale();
  const summary = useTaskSpend(taskId);
  return summary?.providers.length ? taskSpendAria(t, summary, locale) : null;
}

/** The phone task screen's usage section: the popover's lines, always open. */
export function PhoneTaskSpend({ taskId, headingClass }: { taskId: string; headingClass: string }) {
  const summary = useTaskSpend(taskId);
  if (!summary?.providers.length) return null;
  return (
    <section data-phone-task-spend={taskId} className="flex shrink-0 flex-col gap-2">
      <h2 className={`${headingClass} m-0`}><SpendTitle summary={summary} /></h2>
      <div className="phone-spend"><SpendLines summary={summary} /></div>
    </section>
  );
}
