"use client";

import { ChevronRight, Copy, CornerDownRight, Ellipsis } from "lucide-react";
import { useId, useRef, useSyncExternalStore } from "react";

import { copyText } from "../CopyButton";
import { DecisionPointer, decisionPointerOf } from "@/components/decisions/DecisionPointer";
import { fmtWakeClock } from "@/components/wakeupFormat";
import { useLocale } from "@/lib/i18n";
import { conversationAvailabilitySnapshot, subscribeConversationAvailability, type ConversationAvailabilitySnapshot } from "@/lib/mcp/availability";

import { blockTitle, blockWork, callDetail, callEvent, callTitle, wakeAt, type AgentLink, type Block, type CallItem } from "../items";
import { CallDetailView } from "./CallDetail";
import { CopyIcon, Figures, Point, type Tone } from "./parts";
import { useTimeline } from "./surface";

/* Calls: one line each while the agent is at them, one line for all of them
   once it went on (`markBlocks`). A failed call keeps its cause in view, and a
   call that started an agent or wrote to one stays a link of its own. */

export const blockKey = (call: Pick<CallItem, "id">) => `b:${call.id}`;
export const detailKey = (call: Pick<CallItem, "id">) => `d:${call.id}`;

const TONES: Record<CallItem["state"], Tone> = { running: "running", done: "done", failed: "danger", cancelled: "done", unknown: "done" };

const attributes = (call: CallItem) => ({
  "data-tool-row": "", "data-call": call.id, "data-call-state": call.state,
  ...(call.line === null ? { "data-live-call": "" } : {}),
});

/** One call. `within` is the block it was opened from: opening its detail
    while the block still runs keeps that block open afterwards. `nested` calls
    stand under their block's own line, right of the rail. */
function CallRow({ call, open, nested = false, within }: { call: CallItem; open: boolean; nested?: boolean; within?: readonly CallItem[] }) {
  const { t, locale } = useLocale();
  const { toggle, stale } = useTimeline();
  if (call.state === "failed") return <FailedRow call={call} open={open} nested={nested} within={within} />;
  const title = callTitle(call, t);
  const wakes = wakeAt(call);
  const unsettled = Boolean(stale) && call.state === "running";
  const state = wakes !== null ? t("conversation.call.wakeAt", { time: fmtWakeClock(wakes, locale) })
    : unsettled ? t("feed.wasRunning")
    : call.state === "running" || call.state === "done" ? "" : t(`conversation.state.${call.state}`);
  return (
    <Point tone={nested ? "small" : unsettled ? "done" : TONES[call.state]} data-nested={nested ? "" : undefined} {...attributes(call)}>
      <button type="button" className="tl-line" aria-expanded={open} title={state ? `${title} · ${state}` : title}
        onClick={() => toggle([detailKey(call), ...(open ? [] : (within ?? []).map(blockKey))], !open)}>
        <span className={open ? "tl-whole" : "tl-cut"} data-call-title="">{title}</span>
        {/* Whole at every width: the title gives way first. */}
        {state ? <span className="tl-elapsed tl-after" data-call-outcome="">· {state}</span> : null}
        {call.state === "running" && !unsettled ? <span className="sr-only">{t("conversation.state.running")}</span> : null}
        <Figures durationMs={call.durationMs} context={call.context} />
      </button>
      {open ? <CallDetailView item={call} /> : null}
    </Point>
  );
}

/** What failed and why, on the line, with one Copy and ⋯. */
function FailedRow({ call, open, nested, within }: { call: CallItem; open: boolean; nested: boolean; within?: readonly CallItem[] }) {
  const { t } = useLocale();
  const { toggle } = useTimeline();
  const title = callTitle(call, t);
  const whole = call.cause ? `${title}: ${call.cause}` : `${title} · ${t("conversation.state.failed")}`;
  const flip = () => toggle([detailKey(call), ...(open ? [] : (within ?? []).map(blockKey))], !open);
  return (
    <Point tone="danger" data-nested={nested ? "" : undefined} {...attributes(call)} data-failed="">
      <div className="tl-row">
        <button type="button" className="tl-line tl-failed" aria-expanded={open} title={whole} onClick={flip}>
          {call.cause ? <span className="sr-only">{t("conversation.state.failed")}: </span> : null}
          {/* A long title gives way first: the cause is what the row is for. */}
          {open || !call.cause ? <span className={open ? "tl-whole" : "tl-cut"} data-call-title="">{whole}</span> : (
            <span className="tl-why" data-call-title=""><span className="tl-cut">{title}</span><span className="whitespace-pre">{": "}</span><span className="tl-cause">{call.cause}</span></span>
          )}
        </button>
        <CopyIcon text={call.cause || whole} label={t("conversation.detail.copyCause")} />
        <StepMenu call={call} open={open} flip={flip} />
      </div>
      {open ? <CallDetailView item={call} /> : null}
    </Point>
  );
}

function StepMenu({ call, open, flip }: { call: CallItem; open: boolean; flip: () => void }) {
  const { t } = useLocale();
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const place = () => {
    const panel = menu.current, at = button.current?.getBoundingClientRect();
    if (!panel || !at) return;
    const width = panel.offsetWidth || 200, height = panel.offsetHeight || 80;
    /* Clear of the whole row: a cause of several lines goes on beside the button. */
    const row = button.current!.closest(".tl-row")!.getBoundingClientRect();
    const below = row.bottom + 2 + height <= window.innerHeight - 8;
    panel.style.left = `${Math.max(8, Math.min(at.right - width, window.innerWidth - width - 8))}px`;
    panel.style.top = `${below ? row.bottom + 2 : Math.max(8, row.top - 2 - height)}px`;
  };
  const hide = () => menu.current?.hidePopover?.();
  const copyInput = () => {
    const { input } = callDetail(call);
    void copyText(input?.kind === "command" ? input.text : input?.kind === "fields" ? input.fields.map((field) => `${field.name}: ${field.value}`).join("\n") : callTitle(call, t));
    hide();
  };
  const isCommand = Boolean(callEvent(call)?.command);
  return (
    <>
      <button ref={button} type="button" className="tl-icon" aria-label={t("conversation.detail.more")} title={t("conversation.detail.more")} aria-haspopup="menu" popoverTarget={id} data-step-menu="">
        <Ellipsis aria-hidden />
      </button>
      <div ref={menu} id={id} popover="auto" role="menu" className="tl-menu" onToggle={(event) => {
        if (event.newState !== "open") return;
        place();
        window.addEventListener("scroll", hide, { capture: true, once: true });
      }}>
        <button type="button" role="menuitem" onClick={() => { hide(); flip(); }}><CornerDownRight aria-hidden />{t(open ? "conversation.detail.hide" : "conversation.detail.show")}</button>
        <button type="button" role="menuitem" onClick={copyInput}><Copy aria-hidden />{t(isCommand ? "conversation.detail.copyCommand" : "conversation.detail.copyInput")}</button>
      </div>
    </>
  );
}

const useAvailability = (): ConversationAvailabilitySnapshot =>
  useSyncExternalStore(subscribeConversationAvailability, conversationAvailabilitySnapshot, conversationAvailabilitySnapshot);

/** The conversation to open, once Delegatus has it listed. */
function agentHref(agent: AgentLink | undefined, { ids, native, loaded }: ConversationAvailabilitySnapshot): string | null {
  if (!agent || !loaded) return null;
  const id = agent.conversationId && ids.has(agent.conversationId) ? agent.conversationId : agent.nativeId ? native.get(agent.nativeId) ?? null : null;
  return id ? `#c=${encodeURIComponent(id)}` : null;
}

/** An agent this conversation started, or wrote to: one visible link to it. */
function AgentRow({ call, open }: { call: CallItem; open: boolean }) {
  const { t } = useLocale();
  const { toggle, stale } = useTimeline();
  const available = useAvailability();
  const agent = call.agents[0];
  const href = agentHref(agent, available);
  const title = callTitle(call, t);
  const failed = call.state === "failed";
  const unsettled = Boolean(stale) && call.state === "running";
  const starting = !href && !failed && !unsettled && agent?.creates === true && call.state !== "unknown" && call.state !== "cancelled";
  const flip = () => toggle([detailKey(call)], !open);
  const at = title.indexOf(": ");
  const words = failed && call.cause ? `${title}: ${call.cause}` : title;
  return (
    <Point tone={failed ? "danger" : "agent"} {...attributes(call)} data-agent-row="">
      <div className="tl-row">
        {href ? (
          <a className="tl-line" href={href} title={words} data-agent-link={agent!.conversationId ?? agent!.nativeId ?? ""}>
            {at > 0
              ? <span className={open ? "tl-whole" : "tl-cut"} data-call-title="">{words.slice(0, at + 2)}<span className="tl-link">{words.slice(at + 2)}</span></span>
              : <span className={`${open ? "tl-whole" : "tl-cut"} tl-link`} data-call-title="">{words}</span>}
          </a>
        ) : (
          <button type="button" className={`tl-line${failed ? " tl-failed" : ""}`} aria-expanded={open} title={words} onClick={flip} data-agent-pending={starting ? "" : undefined}>
            <span className={open ? "tl-whole" : "tl-cut"} data-call-title="">{words}</span>
            {starting ? <span className="tl-elapsed">{t("conversation.agent.starting")}</span> : null}
            {unsettled ? <span className="tl-elapsed" data-call-outcome="">{t("feed.wasRunning")}</span> : null}
          </button>
        )}
        <button type="button" className="tl-icon" aria-expanded={open} aria-label={t("conversation.agent.details")} title={t("conversation.agent.details")} onClick={flip}><ChevronRight className="tl-chevron" aria-hidden /></button>
      </div>
      {open ? <CallDetailView item={call} /> : null}
    </Point>
  );
}

export function AloneCall({ call, open }: { call: CallItem; open: boolean }) {
  const event = callEvent(call);
  const decision = event ? decisionPointerOf(event) : null;
  if (decision) return <Point tone="warning" {...attributes(call)}><DecisionPointer target={decision} /></Point>;
  return <AgentRow call={call} open={open} />;
}

/** `opened` holds the keys of this block's calls the reader opened; `held`
    says the reader is among them, so they stay until the reader leaves. */
export function BlockRows({ block, opened, held = false }: { block: Block; opened: ReadonlySet<string>; held?: boolean }) {
  const { t } = useLocale();
  const { toggle, phone } = useTimeline();
  const { calls } = block;
  /* One call reads the same in both states, so it is never folded and never
     drawn anew when the agent goes on. */
  const plain = block.open || calls.length === 1;
  const open = plain || held || calls.some((call) => opened.has(blockKey(call)));
  /* The wide line names the work; the phone's has room for a count of it. */
  const steps = plain ? "" : blockTitle(block, t);
  const title = plain || phone ? steps : blockWork(block, t);
  return (
    <>
      {plain ? null : (
        <Point tone="done" data-block={open ? "open" : "folded"}>
          <button type="button" className="tl-line tl-block" aria-expanded={open} title={phone ? title : `${steps}: ${title}`} data-block-line=""
            onClick={() => toggle(open ? calls.flatMap((call) => [blockKey(call), detailKey(call)]) : calls.map(blockKey), !open)}>
            <span className="tl-cut">{title}</span>
            <ChevronRight className="tl-chevron" aria-hidden />
            <Figures durationMs={block.durationMs} context={block.context} scope="calls" />
          </button>
        </Point>
      )}
      {(open ? calls : calls.filter((call) => call.state === "failed")).map((call) => (
        <CallRow key={call.key} call={call} open={opened.has(detailKey(call))} nested={!plain && open}
          within={block.open && calls.length > 1 ? calls : undefined} />
      ))}
    </>
  );
}
