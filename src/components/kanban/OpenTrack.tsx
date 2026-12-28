"use client";

import { ArrowLeft, Check, ChevronDown, ChevronLeft, CornerUpLeft, FileDiff, GitMerge, MessageCircleQuestion, MessageSquareText, MoreHorizontal, Pause, Play, SkipForward, User, VolumeX, X } from "lucide-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { EngineMark } from "@/components/EngineMark";
import { browserFetch } from "@/components/laneReview/client";
import { LaneReviewSheet } from "@/components/laneReview/LaneReviewSheet";
import { useLaneChanges } from "@/components/laneReview/useLaneChanges";
import { stageConversationFile } from "@/components/pipelines/cloudConversation";
import { attemptConversation } from "@/components/pipelines/pipelineModel";
import { TaskIconGlyph } from "@/components/tasks/TaskIcon";
import { WorkLinkChip } from "@/components/workLinks/WorkLinkChips";
import { useWorkLinks } from "@/components/workLinks/workLinksContext";
import { usePipelineFullRecord } from "@/hooks/useFiles";
import type { TaskDecision } from "@/lib/decisions/taskDecisions";
import { useLocale } from "@/lib/i18n";
import { isCloudConversationPath } from "@/lib/pipelines/cloudStage";
import type { Pipeline } from "@/lib/pipelines/types";
import type { AlbumPage } from "@/lib/taskAlbum/album";
import { displayTaskIcon } from "@/lib/tasks/taskIconSuggest";
import type { FileEntry } from "@/lib/types";
import { hasTrackControl, type LaneAct } from "./cardMenu";
import { summarizePipeline, type KanbanCard, type KanbanPipeline } from "./kanbanModel";
import { AskButton } from "./OpenedCard";
import { pipelineActionOptions, pipelineEnded } from "./stagesModel";
import { decisionWords, duration, groupOf, headline, laneName, queueLine, titleOf, trackLaneState, trackQuestions, trackSteps, type Step } from "./trackModel";
import { StageQuestion, TrackQuestion } from "./TrackQuestion";

const TrackTalk = lazy(() => import("./TrackTalk"));

export interface TrackPorts {
  files: readonly FileEntry[];
  open: (card: KanbanCard) => void;
  close: () => void;
  menu: (card: KanbanCard, anchor: HTMLElement) => void;
  onKey?: (card: KanbanCard, event: KeyboardEvent<HTMLElement>) => void;
  ask?: (card: KanbanCard) => void;
  asked?: (project: string, chip: { title: string }) => void;
  act: (card: KanbanCard, pipeline: Pipeline, act: LaneAct) => void;
  busy: (pipeline: Pipeline) => boolean;
  conversation: (target: { path: string | null; conversationId: string | null }) => void;
  whole: (card: KanbanCard) => void;
}

type Frame = { pipelineId: string; stageId: string; attempt: number; src: string };
type Records = { decisions: TaskDecision[]; frames: Frame[] };
const EMPTY: Records = { decisions: [], frames: [] };

function withPictures(reports: Frame[], album?: AlbumPage) {
  const frames = [...reports];
  const seen = new Set(frames.map(f => JSON.stringify([f.pipelineId, f.stageId, f.attempt, f.src])));
  for (const { source: { stage }, src } of album?.items ?? []) {
    if (!stage) continue;
    const key = JSON.stringify([stage.pipelineId, stage.stageId, stage.attempt, src]);
    if (seen.has(key)) continue;
    seen.add(key);
    frames.push({ ...stage, src });
  }
  return frames;
}

async function readRecord<T>(id: string, part: string, signal: AbortSignal): Promise<T | undefined> {
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(id)}/${part}`, { cache: "no-store", signal });
    if (response.ok) return await response.json();
  } catch { /* Optional evidence. A failed read must never reuse another task's rows. */ }
}

function useTrackRecords(card: KanbanCard, stageOpen: boolean): Records {
  const [records, set] = useState<{ key: string; value: Records; cursor?: string | null }>();
  const id = card.task?.id;
  const key = JSON.stringify([card.project, id, card.task?.updatedAt, card.task?.prototypeReview, ...card.pipelines.map(({ pipeline: p }) =>
    [p.id, p.state, p.boardRevision, p.decisionAnswers?.length, p.runs.map(r => [r.attempts.length, r.attempts.at(-1)?.completedAt])])]);
  useEffect(() => {
    if (!id) return;
    const stop = new AbortController();
    void Promise.all([
      readRecord<Records>(id, "decisions", stop.signal),
      readRecord<Records>(id, "picture?stages=1", stop.signal),
      readRecord<AlbumPage>(id, "album?limit=200", stop.signal),
    ]).then(([history, reports, album]) => {
      if (stop.signal.aborted) return;
      const frames = withPictures(reports?.frames ?? [], album);
      set({ key, value: { decisions: history?.decisions ?? [], frames }, cursor: album?.nextCursor });
    });
    return () => stop.abort();
  }, [id, key]);
  // Older conversation pictures are needed only when a stage opens.
  const cursor = records?.key === key ? records.cursor : null;
  useEffect(() => {
    if (!id || !stageOpen || !cursor) return;
    const stop = new AbortController();
    void readRecord<AlbumPage>(id, `album?limit=200&cursor=${encodeURIComponent(cursor)}`, stop.signal).then(page => {
      if (!page || stop.signal.aborted) return;
      set(held => held?.key === key && held.cursor === cursor ? {
        key, value: { ...held.value, frames: withPictures(held.value.frames, page) },
        cursor: Number(page.nextCursor) > Number(cursor) ? page.nextCursor : null,
      } : held);
    });
    return () => stop.abort();
  }, [id, key, stageOpen, cursor]);
  return records?.key === key ? records.value : EMPTY;
}

function Links({ pipeline }: { pipeline: Pipeline }) {
  const { t } = useLocale();
  const links = useWorkLinks().of({ kind: "pipeline", id: pipeline.id });
  const pr = links?.links.find(link => link.kind === "pr");
  const { load } = useLaneChanges(browserFetch, pipeline.id);
  const changes = load.kind === "ready" ? load.summary : null;
  const [open, set] = useState(false);
  return <>
    {(changes || pr) && <span className="op-links">
      {changes && <button type="button" className="op-changes" title={t("tracks.changes")} onClick={() => set(true)}><FileDiff aria-hidden />{ `+${changes.added} −${changes.removed}` }</button>}
      {pr && <WorkLinkChip link={pr} />}
    </span>}
    {open && <LaneReviewSheet pipelineId={pipeline.id} title={pipeline.name ?? pipeline.task} onClose={() => set(false)} />}
  </>;
}

function Decided({ row, size, compact }: { row: TaskDecision; size: number; compact?: boolean }) {
  const { t, locale } = useLocale();
  const role = row.author === "seat" ? "orchestrator" : row.author === "legatus" ? "legatus" : null;
  const { who, choice: words } = decisionWords(t, row);
  const face = <span className="op-who" aria-label={who} title={who} role="img" data-by={role ?? (row.author === "operator" ? "you" : row.author)} style={{ "--s": size + "px" } as CSSProperties}>
    {role ? <RoleAvatar role={role} size={size} /> : <User aria-hidden />}</span>;
  const choice = <b title={row.kind === "stage" ? row.answer : row.comment ?? words ?? undefined}>{words}</b>;
  return compact ? <span className="op-choice">{face}{choice}</span> : <div className="op-decided">
    {face}<div><p>{row.question}</p>{choice}<small>{who} <time dateTime={row.at}>{new Date(row.at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false })}</time></small></div>
  </div>;
}

/** Where the lane stands now: at work, held, silent or waiting for an answer. */
const WORKING: readonly Step["state"][] = ["run", "paused", "silent", "asks"];
const ENDS = { passed: Check, paused: Pause, silent: VolumeX, back: CornerUpLeft, failed: X, skipped: SkipForward, asks: MessageCircleQuestion, asked: MessageCircleQuestion };
function Doer({ step, size }: { step: Step; size: number }) {
  const { t } = useLocale();
  const End = step.state === "run" || step.state === "ahead" ? null : ENDS[step.state];
  const engine = step.attempt?.effectiveRole.engine;
  const label = step.state === "silent" ? t("tracks.quiet") : step.state === "asks" ? t("laneQuestion.status") : t(`tracks.${step.state}`);
  return <span className="op-doer" role="img" aria-label={label} data-state={step.state} style={{ "--s": size + "px" } as CSSProperties}>
    <RoleAvatar role={step.role} size={size} />
    {End && <i data-end={step.state}><End aria-hidden /></i>}
    {step.state === "run" && engine && <i data-end="run"><EngineMark engine={engine} size={12} /></i>}
  </span>;
}

/** A step narrower than this breaks its name. */
const STEP = 164, GAP = 3, PEEK = 56;

/** The way from left to right. A row too long for the panel opens at the step
    at work, with whole steps on the screen and the next one fading at the edge
    it continues past. It moves only when it opens: afterwards it is the reader's. */
function Steps({ current, count, phone, children }: { current: number; count: number; phone: boolean; children: ReactNode }) {
  const row = useRef<HTMLOListElement>(null);
  const placed = useRef(false);
  useLayoutEffect(() => {
    const list = row.current;
    if (!list || phone) return;
    const edges = () => {
      list.toggleAttribute("data-before", list.scrollLeft > 1);
      list.toggleAttribute("data-after", list.scrollLeft + list.clientWidth < list.scrollWidth - 1);
    };
    const fit = () => {
      const style = getComputedStyle(list);
      const room = list.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
      if (room <= 0) return;
      if (count * (STEP + GAP) - GAP <= room) list.style.removeProperty("--step");
      else {
        const shown = Math.max(1, Math.floor((room - PEEK) / (STEP + GAP)));
        list.style.setProperty("--step", Math.max(STEP, (room - PEEK) / shown - GAP) + "px");
      }
      const step = list.children[current];
      if (!placed.current && step) {
        placed.current = true;
        const past = step.getBoundingClientRect().right - list.getBoundingClientRect().right + GAP + PEEK / 2;
        if (past > 0) list.scrollLeft += past;
      }
      edges();
    };
    fit();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(list);
    list.addEventListener("scroll", edges, { passive: true });
    return () => { observer?.disconnect(); list.removeEventListener("scroll", edges); };
  }, [current, count, phone]);
  return <ol ref={row}>{children}</ol>;
}

interface View {
  card: KanbanCard;
  stageKey: string | null;
  show: (key: string | null) => void;
  phone: boolean;
  now: number;
  ports: TrackPorts;
}

function Way({ view, summary, records }: { view: View; summary: KanbanPipeline; records: Records }) {
  const { card, stageKey, show, phone, ports, now } = view;
  const { t, locale } = useLocale();
  const whole = usePipelineFullRecord(summary.pipeline.id, !!summary.pipeline.omitted?.texts);
  const lane = useMemo(() => summary.pipeline.omitted?.texts && whole.pipeline && whole.pipeline.id === summary.pipeline.id
    ? summarizePipeline(whole.pipeline) : summary, [summary, whole.pipeline]);
  const { pipeline } = lane;
  const steps = useMemo(() => trackSteps(t, lane, ports.files, now), [t, lane, ports.files, now]);
  const selected = steps.find(s => s.key === stageKey);
  const silent = steps.find(s => s.state === "silent");
  const over = pipelineEnded(pipeline);
  const folds = phone && over && card.pipelines.length > 1;
  const [expanded, toggle] = useState(false);
  const open = !folds || expanded;
  const single = steps.length === 1;
  const name = laneName(card, pipeline);
  const { state, text } = trackLaneState(t, pipeline, now, locale);
  const Glyph = silent ? VolumeX : state === "merged" ? GitMerge : state === "passed" ? Check : ["run", "merging", "updating"].includes(state) ? null : Pause;
  const decisions = records.decisions.filter(d => d.pipelineId === pipeline.id && steps.some(s => s.stage.id === d.stageId));
  const asked = (step: Step) => decisions.filter(row => {
    const attempts = steps.filter(s => s.stage.id === row.stageId);
    return (attempts.find(s => s.attempt?.n === row.attempt) ?? attempts[0]) === step;
  });
  const pictures = (step: Step) => records.frames.filter(f => f.pipelineId === pipeline.id && f.stageId === step.stage.id && f.attempt === step.attempt?.n);
  const thumbs = (step: Step) => {
    const list = pictures(step);
    return list.length ? <span className="op-thumbs">{list.map(f => <img key={f.src} src={f.src} alt={step.name} style={{ width: single ? phone ? 220 : 176 : phone ? 28 : 34 }} />)}</span> : null;
  };
  const talk = (step: Step) => {
    const target = attemptConversation(pipeline, step.stage.id, step.attempt);
    if (!target) return null;
    const file = stageConversationFile(t, [pipeline], ports.files, target);
    const press = () => ports.conversation({ path: target.agentPath ?? null, conversationId: target.conversationId ?? null });
    if (!file || isCloudConversationPath(file.path)) return <button type="button" className="op-plain" onClick={press}>{t("tracks.talk")}</button>;
    return <Suspense fallback={null}><TrackTalk key={file.path} file={file} role={step.role} open={press} phone={phone} silent={!selected} /></Suspense>;
  };
  const links = <Links pipeline={pipeline} />;
  return <>
    {!(phone && selected) && <section className="o2-lane" data-single={single || undefined} data-lane={pipeline.id}>
      <header><span className="op-lane">{name && <h2 title={pipeline.task}>{name}</h2>}
        <span className="op-state">{Glyph ? <Glyph aria-hidden /> : <i aria-hidden />}{silent?.quiet ? t("tracks.silent", { time: silent.quiet }) : text}</span>
      </span>{!selected && links}
        {folds && <button type="button" className="cb-fold" aria-expanded={open} aria-label={t("tracks.stages")} onClick={() => toggle(!open)}><ChevronDown aria-hidden /></button>}
      </header>
      {open ? <Steps phone={phone} count={steps.length} current={steps.findLastIndex(s => WORKING.includes(s.state))}>{steps.map(step => <li key={step.key} data-state={step.state}>
        <button type="button" data-step={step.key} disabled={!step.attempt} aria-current={selected === step || undefined} onClick={() => show(step.key)}>
          <span className="o2-part"><Doer step={step} size={36} /><span><b>{step.name}</b>
            {!selected && step.attempt && <small>{step.age && <time>{step.age}</time>}<MessageSquareText className="op-opens" aria-label={t("tracks.talk")} /></small>}
          </span></span>
          {!selected && <span className="o2-made">{phone && thumbs(step)}
            {step.result && <span className="op-did">{step.attempt?.completedAt ? step.result : <b>{step.result}</b>}</span>}
            {(step.findings.length > 0 || !phone && pictures(step).length > 0) && <span className="o1-more">
              {step.findings.length > 0 && <span className="op-chip">{t("tracks.findings", { count: step.findings.length })}</span>}
              {!phone && thumbs(step)}
            </span>}
          </span>}
        </button>
        {!selected && asked(step).map((row, i) => <Decided key={i} size={phone ? 28 : 24} row={row} />)}
      </li>)}</Steps> : decisions.length ? <p className="op-choices">{decisions.map((row, i) => <Decided key={i} size={24} row={row} compact />)}</p> : null}
    </section>}
    {selected ? <article className="op-stage">
      <header>
        {!phone && <button type="button" className="op-round" aria-label={t("tracks.return")} onClick={() => show(null)}><ArrowLeft aria-hidden /></button>}
        <Doer step={selected} size={56} />
        <div><h2>{selected.name} {selected.age && <time>{selected.age}</time>}</h2>{phone && name && <span>{name}</span>}</div>
        {links}
      </header>
      <div className="op-made">
        {selected.findings.length ? <ol className="op-findings">{selected.findings.map((line, i) => <li key={i}>{line}</li>)}</ol> : <p className="op-did">{selected.result}</p>}
        <div className="op-pictures">{pictures(selected).map(f => <img key={f.src} src={f.src} alt={selected.name} />)}</div>
      </div>
      {talk(selected)}
    </article> : silent && talk(silent)}
  </>;
}

export function OpenTrack(view: View & { projectName?: string; style: CSSProperties }) {
  const { t } = useLocale();
  const { card, phone, stageKey, ports, now, show } = view;
  const records = useTrackRecords(card, !!stageKey);
  const title = titleOf(card);
  const summary = headline(card);
  const lanes = card.pipelines.filter(lane => !stageKey || stageKey.startsWith(lane.pipeline.id + ":"))
    .sort((a, b) => a.pipeline.createdAt.localeCompare(b.pipeline.createdAt));
  const loose = records.decisions.filter(row => !lanes.some(({ pipeline }) => pipeline.id === row.pipelineId && pipeline.stages.some(stage => stage.id === row.stageId)));
  const live = card.pipelines.map(lane => lane.pipeline).filter(hasTrackControl);
  const resume = live.every(p => p.state === "paused");
  const action = resume ? "resume" : "pause";
  const hold = () => {
    for (const pipeline of live) {
      const option = pipelineActionOptions(pipeline).find(o => o.action === action && !o.refusal);
      if (option) ports.act(card, pipeline, { quiet: true, action, stageId: option.stageId, stageName: null, expectedAttempt: option.attempt });
    }
  };
  const menu = <button type="button" className="op-round" aria-label={t("tracks.more")} data-menu={card.id} aria-haspopup="menu" onClick={event => ports.menu(card, event.currentTarget)}><MoreHorizontal aria-hidden /></button>;
  const controls = <div className={phone ? "op-dock" : "op-controls"}>
    {card.task && <AskButton card={card} title={card.title} taskId={card.task.id} onAsked={ports.asked} onAsk={ports.ask ? () => ports.ask!(card) : undefined} track={phone ? "phone" : "desktop"} />}
    {live.length > 0 && <button type="button" data-track-action={action} className={resume ? "op-main" : "op-plain"} onClick={hold} disabled={live.some(ports.busy)}>
      {resume ? <Play aria-hidden /> : <Pause aria-hidden />}{t(`boardMenu.${action}`)}</button>}
    {!phone && <>{menu}<button className="op-round" type="button" aria-label={t("tracks.close")} onClick={ports.close}><X aria-hidden /></button></>}
  </div>;
  const done = card.motion.key === "done";
  const age = done ? duration(t, card.task?.doneAt, now) : null;
  const group = groupOf(card, now);
  const reason = !lanes.length && group === "stands" ? queueLine(t, card, group).line : null;
  const { forms, questions } = trackQuestions(card);
  return <div className="o2 cb-tile-host" role="region" tabIndex={-1} aria-label={title} onKeyDown={event => {
      if (event.target !== event.currentTarget) return;
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); ports.close(); }
      else ports.onKey?.(card, event);
    }}
    data-id={card.id} data-kanban-card={card.id} data-opened={card.id} style={view.style}
    data-stage={stageKey || undefined} data-column={!stageKey && lanes.length <= 1 ? "" : undefined}>
    {phone && <div className="track-top">
      <button type="button" className="op-round" aria-label={t(stageKey ? "tracks.return" : "tracks.close")} onClick={() => stageKey ? show(null) : ports.close()}><ChevronLeft aria-hidden /></button>
      <b>{stageKey ? title : view.projectName ?? card.project}</b>{!stageKey && menu}
    </div>}
    {!(phone && stageKey) && <header className="o2-head">
      <div className="o2-lead"><div className="o2-name"><TaskIconGlyph name={displayTaskIcon(card.icon, card.title).icon} size={phone ? 30 : 34} strokeWidth={2} />
        <h1><button type="button" title={card.title} onClick={() => ports.whole(card)}>{title}</button></h1>
      </div>
      {done && <p className="op-now"><Check aria-hidden /><b>{t("tracks.passed")}</b>{age && <time>{t("tracks.ago", { time: age })}</time>}</p>}
      {(reason || summary) && !stageKey && <p className="op-summary">{reason || summary}</p>}</div>
      {!phone && controls}
    </header>}
    {!stageKey && forms.map(form => <TrackQuestion key={form.reviewId} form={form} card={card} now={now} phone={phone} />)}
    {!stageKey && questions.map(q => <StageQuestion key={`${q.pipelineId}:${q.stage.id}:${q.attempt}`} question={q} now={now} phone={phone} />)}
    {!card.pipelines.length && card.description && <p className="op-about">{card.description}</p>}
    {lanes.map(lane => <Way key={lane.pipeline.id} view={view} summary={lane} records={records} />)}
    {!stageKey && loose.map((row, i) => <Decided key={i} row={row} size={34} />)}
    {phone && !stageKey && controls}
  </div>;
}
