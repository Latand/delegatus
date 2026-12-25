"use client";

import { ChevronRight } from "lucide-react";
import { useState, type CSSProperties, type ReactNode } from "react";

import { DelegatusMark } from "@/components/brand/BrandMark";
import { RoleAvatar, useConversationRole } from "@/components/brand/RoleAvatar";
import { DeputyMark, useDeputyInk } from "@/components/conversation/deputyInk";
import { quoteHead } from "@/components/conversation/deputyPlacement";
import { EngineMark } from "@/components/EngineMark";
import { frameRoleName } from "@/components/RoleFrameMark";
import { useLocale, type TFunction } from "@/lib/i18n";
import { roleFromWord, type FrameRole } from "@/lib/roleFrames";
import { roleKey } from "@/lib/seatWords";

import { clockTime, hhmm } from "../../utils";
import { BlobCard } from "../cards/BlobCard";
import { MandateCard } from "../cards/MandateCard";
import { MemCitationCard } from "../cards/MemCitationCard";
import { parseProtocolPayload, ProtocolMessageBody } from "../cards/ProtocolMessage";
import { ReviewCard } from "../cards/ReviewCard";
import { noticeTitle, unknownTitle, type AnswerItem, type CardItem, type MessageItem, type NoticeItem, type PicturesItem, type ThoughtItem, type UnknownItem, type VisualItem } from "../items";
import { resolveDeliveredItem } from "../deliveredItem";
import { MemoryOnMessage } from "../MemoryOnMessage";
import { useMessageProvenance } from "../messageProvenance";
import type { Item } from "../parse";
import { md, mdBlocks, mdImages, MdMessageSourceContext, StreamingMd, VisualFigure } from "../markdown";
import { SpeakButton } from "../SpeakButton";
import { ENGINE_LABEL } from "../engineLabel";
import { UserMessageRow } from "../UserMessageRow";
import { CopyIcon, Point, spellDuration } from "./parts";
import { PictureRows } from "./Pictures";
import { useTimeline } from "./surface";

/* ---------- answers ---------- */

const TILE = { codex: "codex", openclaw: "openclaw" } as Record<string, string>;

/** Who answers, on the line: the role's costume, or the engine's own mark. */
function AnswerNode({ role, deputy }: { role: FrameRole | null; deputy: boolean }) {
  const { phone, engine } = useTimeline();
  if (deputy) return <DeputyMark engine={engine} />;
  if (role) return <RoleAvatar role={role} size={phone ? 20 : 24} />;
  const colour = TILE[engine] ?? "claude";
  return (
    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[color:var(--engine-fill-ink)]"
      style={{ backgroundColor: `var(--color-${colour})`, "--engine-mark-cut": `var(--color-${colour})` } as CSSProperties}>
      <EngineMark engine={engine} size={12} tone="inherit" />
    </span>
  );
}

/** The agent's own words are the one text whose blocks are drawn. */
const FIGURES = { components: true };

/** `continues`: more of the answer above, so it has no head of its own;
    `whole` is all of an answer whose head stands here. */
export function AnswerRow({ item, speakText, speechId, continues = false, whole, resumesAsk }: {
  item: AnswerItem;
  speakText?: string;
  speechId?: string;
  continues?: boolean;
  whole?: string;
  /** The seat goes on after a parallel self's block: whose words it answers. */
  resumesAsk?: string | null;
}) {
  const { t, locale } = useLocale();
  const { engine, cwd, phone } = useTimeline();
  const deputy = useDeputyInk();
  const conversationRole = useConversationRole();
  const time = clockTime(item.at);
  /* An answer that was written here keeps its paragraphs when it ends and when
     its record arrives; one read from the transcript is drawn once. */
  const [arrived] = useState(item.streaming);
  const ask = resumesAsk ? quoteHead(resumesAsk) : null;
  return (
    <Point node={continues ? <span /> : <AnswerNode role={deputy ? null : conversationRole} deputy={deputy} />} data-answer="" data-continues={continues ? "" : undefined}>
      <div data-tts-message={`${engine}:${item.at ?? item.key}`} data-mobile-message={phone ? "agent" : undefined}>
        {continues ? null : (
          <div className="tl-head" data-answer-head="" data-seat-speaker={resumesAsk === undefined ? undefined : "resumes"} title={resumesAsk ?? undefined}>
            {/* With no costume on the line, the engine's mark stands there already. */}
            {deputy || conversationRole ? <EngineMark engine={engine} size={12} /> : null}
            <b data-answer-name="">{deputy ? t(roleKey(conversationRole, "deputy.participant")) : ENGINE_LABEL[engine]}</b>
            {time ? <time title={hhmm(item.at)}>{time}</time> : null}
            {item.turnMs !== null ? <span className="tl-turn" data-response-duration="">· {t("conversation.turn.took", { d: spellDuration(item.turnMs, locale, t) })}</span> : null}
            {ask ? <span className="tl-cut" data-seat-continues="">· {t("deputy.resumes", { ask })}</span> : null}
            {item.streaming ? null : (
              <span className="tl-head-actions">
                {speakText ? <SpeakButton text={speakText} answerId={speechId} /> : null}
                <CopyIcon text={whole ?? item.text} label={t("feed.copyMd")} />
              </span>
            )}
          </div>
        )}
        {item.omitted ? <div data-live-turn-omitted-chars="" className="tl-elapsed">{t("feed.liveOmittedChars", { chars: item.omitted })}</div> : null}
        <div className={`tl-prose${deputy ? " tl-ink-second" : ""}`} data-tts-body="">
          <MdMessageSourceContext.Provider value={cwd}>{arrived ? <StreamingMd text={item.text} streaming={item.streaming} components={!item.plain} /> : mdBlocks(item.text, 0, item.plain ? undefined : FIGURES)}</MdMessageSourceContext.Provider>
        </div>
      </div>
    </Point>
  );
}

/** A figure the agent showed with a call, drawn as the same block in an answer is. */
export const VisualRow = ({ item }: { item: VisualItem }) => (
  <Point data-visual={item.visual.kind}>
    <div className="tl-prose tl-figure"><VisualFigure visual={item.visual} /></div>
  </Point>
);

/** What the agent thinks, in its place, as plain quiet text. */
export function ThoughtRow({ item }: { item: ThoughtItem }) {
  const { cwd } = useTimeline();
  return (
    <Point tone="small" data-thought="">
      <div className="tl-thought"><MdMessageSourceContext.Provider value={cwd}>{mdBlocks(item.text.trim())}</MdMessageSourceContext.Provider></div>
    </Point>
  );
}

/* ---------- messages from and to other agents ---------- */

export function agentRoleLabel(role: string, t: TFunction): string {
  switch (role.toLowerCase()) {
    case "orchestrator": return t("render.senderRoleOrchestrator");
    case "reviewer": return t("render.senderRoleReviewer");
    case "builder": return t("render.senderRoleBuilder");
    case "gateway": return t("render.senderRoleGateway");
    case "api-client": return t("render.senderRoleApiClient");
    case "controller":
    case "pipeline":
    case "flow":
    case "seat-tick": return "Delegatus";
    default: return role.charAt(0).toUpperCase() + role.slice(1);
  }
}

/** The costume of an agent that wrote here: its role, or the plain one.
    Delegatus's own relays and unknown words keep the product's mark. */
export function cardAvatarRole(peer: string, t: TFunction): FrameRole | null {
  const role = roleFromWord(peer);
  if (role) return role;
  return peer === "agent" || peer === t("render.agentPeer") ? "neutral" : null;
}

const LONG = 420;
const LONG_LINES = 6;

function AgentMessageRow({ item, source }: { item: MessageItem; source: Extract<Item, { kind: "tmsg" }> | null }) {
  const { t } = useLocale();
  const { phone } = useTimeline();
  const [whole, setWhole] = useState(false);
  const protocol = parseProtocolPayload(item.text);
  const role = cardAvatarRole(item.name, t);
  const name = role ? frameRoleName(t, role) : item.name === t("render.agentPeer") ? t("render.agentLabel") : agentRoleLabel(item.name, t);
  const long = !protocol && (item.text.length > LONG || item.text.split("\n").length > LONG_LINES);
  const shown = long && !whole ? `${item.text.split("\n").slice(0, LONG_LINES).join("\n").slice(0, LONG).trimEnd()}…` : item.text;
  const summary = source?.summary ?? "";
  const project = source?.senderProject;
  const time = clockTime(item.at);
  return (
    <Point node={role ? <RoleAvatar role={role} size={phone ? 20 : 24} /> : <DelegatusMark size={20} />} data-answer="" data-agent-message="">
      <div className="tl-message">
        <div className="tl-head">
          <b className="tl-cut" data-agent-author="" data-agent-role={item.name}>{name}</b>
          {project ? <span className="tl-cut" data-agent-project="" title={project}>{project}</span> : null}
          {time ? <time title={hhmm(item.at)}>{time}</time> : null}
          {item.conversationId ? <a className="tl-link" href={`#c=${encodeURIComponent(item.conversationId)}`} data-agent-link={item.conversationId}>{t("mcp.link.conversation")}</a> : null}
          <span className="tl-head-actions"><CopyIcon text={item.text} label={t("feed.copyMd")} /></span>
        </div>
        {protocol ? <ProtocolMessageBody payload={protocol} /> : (
          <div className="tl-message-text">
            {/* The sender's folder is not known here, and this agent's is not theirs. */}
            <MdMessageSourceContext.Provider value={null}>
              {summary ? <div className="font-semibold text-primary">{md(summary)}</div> : null}
              {mdBlocks(shown, mdImages(summary).length)}
            </MdMessageSourceContext.Provider>
          </div>
        )}
        {long ? <button type="button" className="tl-text-button" data-closes-above="" aria-expanded={whole} onClick={() => setWhole(!whole)}>{t(whole ? "conversation.message.short" : "conversation.message.whole")}</button> : null}
        {item.pictures.length ? <PictureRows pictures={item.pictures} /> : null}
      </div>
    </Point>
  );
}

export function MessageRow({ item }: { item: MessageItem }) {
  const { t } = useLocale();
  const { phone } = useTimeline();
  const provenance = useMessageProvenance();
  const record = item.entry?.item;
  const source = record ? resolveDeliveredItem(record, provenance) : null;
  if (item.from === "agent") return <AgentMessageRow item={item} source={source?.kind === "tmsg" ? source : null} />;
  /* A picture sent without words names its delivery on the entry alone. */
  const delivery = item.entry?.submissionDedup ? provenance.submissionFor(item.entry.submissionDedup)
    : item.entry?.deliveryId ? provenance.messageFor?.(item.entry.deliveryId)?.submissionId : null;
  const sender = (record ? provenance.senderFor(record) : null) ?? provenance.senderForSubmission(delivery);
  const memory = record ? provenance.memoryOn?.(record) : undefined;
  return (
    <UserMessageRow text={item.text} at={item.sentAt ?? item.at} pictures={[...item.pictures, ...item.files]} sender={sender}
      selectedContext={source?.kind === "user" ? source.selectedContext ?? null : null}
      spoken={source?.kind === "tmsg" && source.voiceRelay ? t("render.voiceDelegatusLabel") : undefined}
      below={memory && (memory.added.length || memory.none) ? <MemoryOnMessage memory={memory} mobile={phone} /> : undefined} />
  );
}

/* ---------- events, unknown records, cards, pictures ---------- */

/** One quiet line; what the engine wrote with it opens under it. */
function EventRow({ title, body, tone = "small", children, ...rest }: { title: string; body: string; tone?: "small" | "danger" | "warning"; children?: ReactNode } & Record<`data-${string}`, string | undefined>) {
  const [open, setOpen] = useState(false);
  return (
    <Point tone={tone} {...rest}>
      {body ? (
        <button type="button" className="tl-line" aria-expanded={open} title={title} onClick={() => setOpen(!open)}>
          <span className="tl-cut">{title}</span><ChevronRight className="tl-chevron" aria-hidden />
        </button>
      ) : <div className="tl-line"><span className="tl-whole">{title}</span></div>}
      {children}
      {open ? <pre className="tl-notice-body" tabIndex={0}>{body}</pre> : null}
    </Point>
  );
}

export function NoticeRow({ item }: { item: NoticeItem }) {
  const { t } = useLocale();
  const title = noticeTitle(item, t);
  if (item.event === "turn-failed") {
    const auth = item.failure?.reason === "auth";
    return (
      <Point tone="danger" data-notice={item.event} data-turn-error={item.failure?.reason}>
        <div role="status">
          <div className="tl-line tl-failed"><b className="tl-whole font-semibold">{title}</b></div>
          <div className="tl-notice-text">
            {/* The provider's own words, where the reader may show them: when the limit ends, what to change. */}
            {item.text || t(auth ? "render.turnFailedAuthBody" : "render.turnFailedBody")}
            {auth ? <>{item.text ? <br /> : " "}{t("render.turnFailedAuthHint")}</> : null}
            {item.failure?.code ? <> <code data-turn-error-code="">{item.failure.code}</code></> : null}
            {item.failure?.withheld ? ` · ${t("render.turnFailedWithheld")}` : ""}
          </div>
        </div>
      </Point>
    );
  }
  const compact = item.entry?.item.kind === "compact" ? item.entry.item : null;
  const detail = compact ? [
    compact.trigger ? t(compact.trigger === "auto" ? "render.compactAuto" : "render.compactManual") : "",
    compact.preTokens ? t("render.compactPre", { n: Math.round(compact.preTokens / 1000) }) : "",
  ].filter(Boolean).join(", ") : item.event !== "system" ? ""
    /* A record with no name of its own says how it begins. A Codex record of the
       `system` role carries that word as its name, in every language. */
    : item.label === "system" || item.label === t("render.system") ? item.text.trim().split("\n", 1)[0]!.slice(0, 160) : item.label;
  if (item.event === "note") return <Point tone="small" data-notice="note"><div className="tl-line"><span className="tl-whole">{md(item.text)}</span></div></Point>;
  return <EventRow title={detail ? `${title}: ${detail}` : title} body={item.event === "earlier" ? "" : item.text} tone={item.event === "retry" ? "warning" : "small"} data-notice={item.event} />;
}

export function UnknownRow({ item }: { item: UnknownItem }) {
  const { t } = useLocale();
  const source = `${unknownTitle(item, t)}${item.summary ? ` · ${item.summary}` : ""}`;
  return <EventRow title={source} body={item.body} data-unknown={item.recordType} />;
}

export const PicturesRow = ({ item }: { item: PicturesItem }) => <Point tone="small"><div className="tl-card"><PictureRows pictures={item.pictures} /></div></Point>;

export function CardRow({ item }: { item: CardItem }) {
  const { t, locale } = useLocale();
  const { card } = item;
  if (card.kind === "voice") return <UserMessageRow text={card.input} copyText={card.input || card.delta} at={item.at} spoken={t("feed.voiceTurn")} transcript={card.delta} />;
  return (
    <Point tone={card.kind === "mandate" ? "agent" : "small"}>
      <div className="tl-card">
        {card.kind === "review" ? <ReviewCard item={card} />
          : card.kind === "mandate" ? <MandateCard item={card} />
          : card.kind === "mem-citation" ? <MemCitationCard item={card} />
          : <BlobCard bytes={card.bytes} text={card.text} />}
      </div>
      {item.turnMs !== null ? <div className="tl-elapsed" data-response-duration="">{t("conversation.turn.took", { d: spellDuration(item.turnMs, locale, t) })}</div> : null}
    </Point>
  );
}
