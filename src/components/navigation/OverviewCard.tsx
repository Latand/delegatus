"use client";

import { useLocale, type TFunction } from "@/lib/i18n";
import type { FrameRole } from "@/lib/roleFrames";

import { RoleAvatar } from "../brand/RoleAvatar";
import { EngineMark } from "../EngineMark";
import { modelGlyphKind, modelGlyphName } from "../kanban/modelGlyph";
import { StageGlyph } from "../kanban/StageGlyph";
import { frameRoleName } from "../RoleFrameMark";
import { Hint, overFoot } from "./Hint";
import { StateDot } from "./StateDot";
import { ageWords } from "./stateWords";
import type { OverviewAgent, OverviewWork } from "./useOverviewWork";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
/** Agents a card names one by one; the rest are a number. */
const NAMED = 3;
const ENGINES: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", copilot: "Copilot", openclaw: "OpenClaw", opencode: "OpenCode" };

export const engineName = (engine: string): string => ENGINES[engine] ?? engine;

function roleName(t: TFunction, role: FrameRole): string {
  return role === "neutral" ? t("overview.conversation") : frameRoleName(t, role);
}

const modelName = ({ engine, model }: OverviewAgent) => (model ? modelGlyphName(engine, model) : engineName(engine));

/** What a card with no agent at work says: who starts next, or that nobody works now. */
const quietWords = (t: TFunction, { role, startsNext }: OverviewWork) => (startsNext && role !== "neutral" ? t("overview.next", { role: roleName(t, role) }) : t("overview.nobodyNow"));

/** The dot says the rest of it: who works on what, for how long and in which copy of the code. */
function CardDot({ work, now }: { work: OverviewWork; now: number }) {
  const { t } = useLocale();
  const age = work.since === null ? null : ageWords(t, work.since, now);
  const [agent, ...others] = work.agents;
  const role = roleName(t, work.role);
  const who = others.length ? t("nav.agentsWorking", { count: work.agents.length }) : agent ? t("nav.joined", { first: role, second: modelName(agent) }) : role;
  const state = age ? t(work.tone === "form" ? "overview.waited" : "overview.worked", { age }) : t(work.tone === "form" ? "overview.needs" : "overview.inProgress");
  if (work.tone === "quiet") return <Hint label={work.title} text={quietWords(t, work)} place={overFoot}><StateDot tone="quiet" /></Hint>;
  const copy = work.agents.find(({ worktree }) => worktree)?.worktree;
  return (
    <Hint label={work.title} text={[who, copy ? t("nav.joined", { first: state, second: t("overview.copy", { name: copy }) }) : state]} place={overFoot}>
      <StateDot tone={work.tone} />
    </Hint>
  );
}

function AgentLine({ agent }: { agent: OverviewAgent }) {
  const { t } = useLocale();
  return (
    <div className="flex items-center gap-1.5" data-card-agent="">
      <RoleAvatar role={agent.role} size={18} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{roleName(t, agent.role)}</span>
      <span className="ml-auto flex shrink-0 items-center gap-1 text-muted">
        {modelGlyphKind(agent.engine, agent.model) ? <StageGlyph state="running" model={{ engine: agent.engine, model: agent.model! }} fallback="dot" badge={false} /> : <EngineMark engine={agent.engine} size={12} />}
        <span>{modelName(agent)}</span>
      </span>
    </div>
  );
}

/**
 * One card: the project it belongs to, its age and state, what the work is and
 * who does it. A card from a worktree names the parent project; the dot's words
 * name the copy. The whole card is one press, its title's.
 */
export function OverviewCard({ work, now, onOpen }: { work: OverviewWork; now: number; onOpen: (work: OverviewWork) => void }) {
  const { t } = useLocale();
  const rest = work.agents.length - NAMED;
  return (
    <article data-card={work.id} data-state={work.tone} data-project={work.project} className="relative flex w-full min-w-0 flex-col rounded-surface border border-border bg-card px-3 py-2.5 shadow-1 hover:border-strong">
      <div data-card-head="" className="relative flex min-h-4 items-start gap-2 text-label leading-4">
        <span className="min-w-0 flex-1 text-secondary [overflow-wrap:anywhere]">{work.name}</span>
        <span className="relative z-10 flex h-4 shrink-0 items-center gap-1.5 tabular-nums text-muted">{work.since === null ? null : ageWords(t, work.since, now)}<CardDot work={work} now={now} /></span>
      </div>
      <h3 className="mt-1 text-body font-semibold leading-[18px]">
        <button type="button" data-card-title="" onClick={() => onOpen(work)} className={`block w-full rounded-[4px] text-left font-semibold [overflow-wrap:anywhere] [text-wrap:pretty] after:absolute after:inset-0 after:content-[''] ${FOCUS}`}>{work.title}</button>
      </h3>
      <div data-card-foot="" className="mt-auto grid gap-1 pt-2 text-label text-secondary">
        {work.tone === "live" ? <>
          {work.agents.slice(0, rest > 0 ? NAMED - 1 : NAMED).map((agent, index) => <AgentLine key={index} agent={agent} />)}
          {rest > 0 ? <div className="pl-6 text-muted">{t("overview.moreAgents", { count: rest + 1 })}</div> : null}
        </> : (
          <div className="flex items-center gap-1.5">
            <RoleAvatar role={work.role} size={18} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{work.tone === "form" ? t("overview.asks", { role: roleName(t, work.role) }) : quietWords(t, work)}</span>
          </div>
        )}
      </div>
    </article>
  );
}

/** A stop: a dot, the work and who has it. It has no button of its own; a press leads to its board. */
export function StoppedLine({ work, now, onOpen }: { work: OverviewWork; now: number; onOpen: (work: OverviewWork) => void }) {
  const { t } = useLocale();
  const age = work.since === null ? null : ageWords(t, work.since, now);
  return (
    <button type="button" data-snap="" data-counted="" data-card-title="" data-card={work.id} data-state="stopped" data-project={work.project} onClick={() => onOpen(work)} className={`flex w-full items-start gap-2 rounded-control px-3 py-1.5 text-left hover:bg-card ${FOCUS}`}>
      <span className="mt-1"><StateDot tone={work.holder === "you" ? "form" : "stopped"} /></span>
      <span className="min-w-0 flex-1 text-label leading-4 text-muted [overflow-wrap:anywhere]">
        <span className="block">{work.name}</span>
        <span className="block text-ui text-secondary">{work.title}</span>
        <span className="block">{t(work.holder === "seat" ? "overview.handled" : work.holder === "you" ? "overview.answerOnCard" : "overview.unhandled")}{age ? ` · ${age}` : ""}</span>
      </span>
    </button>
  );
}
