"use client";

import { ArrowDown, Check, ChevronDown, MessageCircleQuestion, Pause, VolumeX } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { readPlace, writePlace } from "@/components/mobile/phoneKanbanPlace";
import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { EngineMark } from "@/components/EngineMark";
import { TaskIconGlyph } from "@/components/tasks/TaskIcon";
import { TASK_COLOR_HEX } from "@/components/tasks/taskColorHex";
import { useLocale } from "@/lib/i18n";
import { displayTaskIcon } from "@/lib/tasks/taskIconSuggest";
import { KANBAN_STATUSES, type KanbanCard, type KanbanModel } from "./kanbanModel";
import { cardLabel } from "./cardLabel";
import { crew, duration, groupOf, groupTracks, queueLine, titleOf, type Agent, type Group } from "./trackModel";
import { OpenTrack, type TrackPorts } from "./OpenTrack";

const dim = { amber: "25%", lime: "22%", coral: "17%" };
function hue({ color }: KanbanCard): CSSProperties {
  return { "--c": TASK_COLOR_HEX[color ?? "slate"], "--dim": color && color in dim ? dim[color as keyof typeof dim] : "15%" } as CSSProperties;
}

/** Only visible pictures need a read. Replacing a report drops the previous image immediately. */
function Picture({ card, fallback }: { card: KanbanCard; fallback?: ReactNode }) {
  const box = useRef<HTMLSpanElement>(null);
  const [src, set] = useState<string>();
  const id = card.task?.id, picture = card.picture;
  useEffect(() => {
    if (!id || !box.current || typeof IntersectionObserver === "undefined") return;
    const stop = new AbortController();
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void fetch(`/api/tasks/${encodeURIComponent(id)}/picture`, { cache: "no-store", signal: stop.signal })
        .then(response => response.ok ? response.json() : null)
        .then(body => {
          const next = body?.picture;
          if (!stop.signal.aborted && next?.src && (!picture || picture.frame.sha256 === next.frame?.sha256)) set(next.src);
        }).catch(() => undefined);
    });
    observer.observe(box.current);
    return () => { observer.disconnect(); stop.abort(); };
  }, [id, picture]);
  return <span ref={box} className={fallback ? "c2-art" : "c2-shot"}>{src
    ? <img src={src} alt={titleOf(card)} onError={() => set(undefined)} /> : fallback}</span>;
}

function Face({ agent, size }: { agent: Agent; size: number }) {
  const style = { "--s": size + "px" } as CSSProperties;
  if (agent.idle) return <i className="cb-empty" style={style}><Pause aria-hidden /></i>;
  return <span className="cb-face" style={style} data-small={size < 40 || undefined} title={[agent.engine, agent.doing, agent.age].filter(Boolean).join(" · ")}>
    <RoleAvatar role={agent.role} size={size} />
    {agent.engine && <i><EngineMark engine={agent.engine} size={12} label={agent.engine} /></i>}
  </span>;
}

/** At most two lines. The words are cut here because a clamped line sets its
    ellipsis after the text is centred, which pushes the line to one side. */
function Centred({ text, phone }: { text: string; phone: boolean }) {
  const box = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const line = box.current;
    if (!line) return;
    const fit = () => {
      line.textContent = text;
      if (line.scrollHeight <= line.clientHeight + 1) return;
      const words = text.split(/\s+/);
      let kept = 1, over = words.length;
      while (over - kept > 1) {
        const middle = (kept + over) >> 1;
        line.textContent = words.slice(0, middle).join(" ") + "…";
        if (line.scrollHeight <= line.clientHeight + 1) kept = middle;
        else over = middle;
      }
      line.textContent = words.slice(0, kept).join(" ") + "…";
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = line.clientWidth;
    const observer = new ResizeObserver(() => {
      if (line.clientWidth === width) return;
      width = line.clientWidth;
      fit();
    });
    observer.observe(line);
    return () => observer.disconnect();
  }, [text]);
  return <b ref={box} data-phone-card-title={phone ? "" : undefined}>{text}</b>;
}

/** The width of the tracks a 1440 window gives them, and of one bold letter in a name. */
const TRACK = 764, LETTER = 8.6;
/** A name stands on its track while it fits between the icon and the agent, or its words. */
const fits = (title: string, at: number, back: boolean) =>
  title.length * LETTER <= TRACK * at / 100 - (back ? 36 + TRACK * 0.35 : 30) - 52;

function Crew({ list, phone, title, icon }: { list: Agent[]; phone: boolean; title: string; icon: string }) {
  const { t } = useLocale();
  const [open, toggle] = useState(false);
  const active = list.filter(a => !a.idle);
  const paused = list.length - active.length;
  const crowd = <ul className="cb-crowd">{list.map(a => <li key={a.key} data-idle={a.idle || undefined} data-tall={(a.part?.length ?? 0) > 14 || a.doing.length > 20 || undefined}>
    <Face agent={a} size={40} /><span><b>{a.part}</b>{a.age && <time>{a.age}</time>}<em>{a.doing}</em></span>
  </li>)}</ul>;
  if (!phone) return <><span className="c2-run" /><span className="c2-name"><TaskIconGlyph name={icon} size={52} /><h3 data-phone-card-title={phone ? "" : undefined}>{title}</h3></span>{crowd}</>;
  return <>
    <div className="c2-label"><h3 data-phone-card-title={phone ? "" : undefined}>{title}</h3><span>{t("tracks.agents", { count: active.length })}{paused ? ", " + t("tracks.held", { count: paused }) : ""}</span></div>
    <div className="c2-bar"><span className="c2-fill" /><span className="c2-name"><TaskIconGlyph name={icon} size={27} strokeWidth={2} /></span>
      {!open && <span className="c2-agent"><span className="cb-team">{active.slice(0, 8).map(a => <Face key={a.key} agent={a} size={32} />)}</span></span>}
      <button type="button" className="cb-fold" aria-expanded={open} aria-label={t("tracks.team")} onClick={() => toggle(!open)}><ChevronDown aria-hidden /></button>
    </div>
    {open && crowd}
  </>;
}

type RowPorts = Pick<TrackPorts, "menu" | "open" | "onKey">;
const TrackRow = memo(function TrackRow({ card, group, phone, now, tight, open, menu, onKey }: RowPorts & {
  card: KanbanCard; group: Group; phone: boolean; now: number; tight: boolean;
}) {
  const { t } = useLocale();
  const title = card.titlePending ? t("kanban.untitled") : titleOf(card);
  const icon = displayTaskIcon(card.icon, card.title).icon;
  const style = hue(card);
  const pictureKey = card.picture?.frame.sha256 ?? String(card.updatedAtMs);
  const { passed, total } = card.stageProgress ?? { passed: 0, total: 0 };
  const measure = total > 1 && group === "work" ? t("tracks.progress", { passed, total }) : null;
  const at = (phone ? 22 : 27) + (measure ? passed / total : 0) * (phone ? 47 : 56);
  const face = phone ? 46 : 48;
  const back = at > (phone ? 57 : tight ? 50 : card.picture ? 58 : 66);
  const over = !phone && group === "work" && (tight || !fits(title, at, back));
  const agents = group === "work" ? crew(t, card, now) : [];
  const agent = agents[0];
  const multi = agents.length > 1;
  const state = group === "asks" ? "ask" : group;
  const asks = state === "ask", reason = asks || state === "stands";
  const { line, since } = reason ? queueLine(t, card, group) : { line: null, since: null };
  const age = duration(t, since, now);
  const silent = card.motion.reason === "silent";
  const Sign = asks ? MessageCircleQuestion : silent ? VolumeX : Pause;
  const press = () => open(card);
  const keyboard = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      menu(card, event.currentTarget);
    } else if (event.key !== "Enter" && event.key !== " ") onKey?.(card, event);
  };
  return <li className={`cb-tile-host ${group === "work" ? multi ? "c2-crew" : "c2-track" : group === "done" ? "c2-finished" : "c2-queued"}`}
    data-id={card.id} tabIndex={-1} data-kanban-card={card.id} data-card={card.id} data-phone-card={phone ? card.id : undefined} data-task={card.task?.id} data-status={card.status} data-in={group} data-state={state}
    data-back={back || undefined} data-over={over || undefined} data-picture={card.picture ? "" : undefined} data-unmeasured={measure ? undefined : ""}
    style={{ ...style, "--at": at + "%", "--face": face + "px", ...(multi ? { "--longest": Math.max(...title.split(/\s+/).map(word => word.length)) } : {}) } as CSSProperties}>
    <button className="track-hit" type="button" aria-expanded={false} aria-keyshortcuts="Shift+F10"
      aria-label={[cardLabel(t, { card, title, status: card.status, folded: false, host: null }), measure, line, agent?.doing].filter(Boolean).join(", ")} title={[card.title, measure].filter(Boolean).join(" · ")}
      onClick={press} onKeyDown={keyboard} onContextMenu={event => { event.preventDefault(); menu(card, event.currentTarget); }} />
    {group === "done" ? <>
      <span><Picture key={pictureKey} card={card} fallback={<TaskIconGlyph name={icon} size={44} />} /><i><Check aria-hidden /></i></span><Centred text={title} phone={phone} />
    </> : group !== "work" ? <>
      {reason ? <span className="c2-since"><TaskIconGlyph name={icon} size={26} strokeWidth={2} />
        <i className="cb-badge" data-kind={asks ? "ask" : silent ? "silent" : "stands"}><Sign aria-hidden /></i>
        {age && <time>{age}</time>}</span> : <TaskIconGlyph name={icon} size={20} strokeWidth={2} />}
      <div><h3 data-phone-card-title={phone ? "" : undefined}>{title}</h3>{line && <p>{line}</p>}</div>
    </> : multi ? <Crew list={agents} title={title} icon={icon} phone={phone} /> : <>
      {phone ? <div className="c2-label"><h3 data-phone-card-title="">{title}</h3><span>{agent?.doing}</span></div>
        : <span className="c2-name"><TaskIconGlyph name={icon} size={27} strokeWidth={2} /><h3>{title}</h3></span>}
      <div className="c2-bar">
        <span className="c2-fill" />
        {phone && <span className="c2-name"><TaskIconGlyph name={icon} size={27} strokeWidth={2} /></span>}
        {card.picture && <Picture key={pictureKey} card={card} />}
        {agent && <span className="c2-agent"><Face agent={agent} size={face} />{!phone && <span className="cb-says"><b>{agent.doing}</b> {agent.age && <time>{agent.age}</time>}</span>}</span>}
        {phone && agent?.age && <time>{agent.age}</time>}
      </div>
    </>}
  </li>;
});

export function TracksBoard({ model, now, phone = false, ports, opened, projectName, hidden, showHidden, firstRows }: {
  model: KanbanModel; now: number; phone?: boolean; ports: TrackPorts; opened: string | null;
  projectName?: string; hidden?: number; showHidden?: (anchor: HTMLElement) => void; firstRows?: number;
}) {
  const { t } = useLocale();
  const root = useRef<HTMLDivElement>(null);
  const saved = useRef({ top: 0, id: "" });
  const [more, expand] = useState(false);
  const [selected, select] = useState<{ card: string; key: string } | null>(null);
  const stage = selected && selected.card === opened ? selected.key : null;
  const show = (key: string | null) => select(key && opened ? { card: opened, key } : null);
  const cards = useMemo(() => KANBAN_STATUSES.flatMap(status => model.columns[status].shown).concat(model.unlinkedShown), [model]);
  const card = opened ? cards.find(one => one.id === opened && one.task) : null;
  const today = new Date(now).setHours(0, 0, 0, 0);
  const groups = useMemo(() => groupTracks(cards, today, card?.id), [cards, today, card?.id]);
  const id = card?.id;
  const project = cards[0]?.project;
  useLayoutEffect(() => {
    const list = root.current;
    if (!phone || !project || !list || id) return;
    const { column, offsets } = readPlace(project);
    list.scrollTop = offsets[column] ?? 0;
    const remember = () => writePlace(project, { offsets: { [column]: list.scrollTop } });
    list.addEventListener("scroll", remember);
    return () => list.removeEventListener("scroll", remember);
  }, [phone, project, id]);
  useLayoutEffect(() => {
    const board = root.current;
    if (!board) return;
    if (id) {
      if (!saved.current.id) saved.current.top = phone && project ? readPlace(project).offsets[readPlace(project).column] ?? board.scrollTop : board.scrollTop;
      saved.current.id = id;
      board.scrollTop = 0;
      board.querySelector<HTMLElement>("[data-opened]")?.focus({ preventScroll: true });
    } else if (saved.current.id) {
      board.scrollTop = saved.current.top;
      [...board.querySelectorAll<HTMLElement>("[data-id]")].find(row => row.dataset.id === saved.current.id)?.querySelector<HTMLElement>(".track-hit")?.focus({ preventScroll: true });
      saved.current.id = "";
    }
  }, [id, stage, phone, project]);
  const asks = !!card && groupOf(card, today) === "asks";
  /* The phone's list of stages runs down the page, so a long one opens at the
     stage at work. The step keeps its place while the pictures and decisions
     above it arrive, until the reader touches the page. */
  useLayoutEffect(() => {
    const board = root.current, task = board?.querySelector<HTMLElement>("[data-opened]");
    if (!phone || !id || stage || asks || !board || !task || typeof ResizeObserver === "undefined") return;
    const follow = () => {
      const step = task.querySelector('.o2-lane li:is([data-state="run"], [data-state="silent"], [data-state="paused"])')?.getBoundingClientRect();
      const dock = task.querySelector(".op-dock")?.getBoundingClientRect().top;
      const bar = task.querySelector(".track-top")?.getBoundingClientRect().bottom;
      if (step && dock && bar) board.scrollTop += Math.max(0, Math.min(step.bottom + 12 - dock, step.top - 8 - bar));
    };
    const observer = new ResizeObserver(follow);
    const events = ["pointerdown", "touchstart", "wheel", "keydown"] as const;
    const stop = () => { observer.disconnect(); for (const event of events) board.removeEventListener(event, stop); };
    for (const event of events) board.addEventListener(event, stop, { passive: true });
    follow();
    observer.observe(task);
    return stop;
  }, [phone, id, stage, asks]);
  /* What a docked panel leaves the board decides its shape, so the board is measured and the window is not. */
  const [room, resize] = useState<"wide" | "tight" | "narrow">("wide");
  useLayoutEffect(() => {
    const board = root.current;
    if (phone || !board) return;
    const read = () => { const width = board.clientWidth; if (width) resize(width <= 850 ? "narrow" : width <= 1240 ? "tight" : "wide"); };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(board);
    return () => observer.disconnect();
  }, [phone]);
  const narrow = room === "narrow";
  const [filled, fill] = useState(!phone);
  useEffect(() => {
    if (filled || firstRows) return;
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => fill(true)); });
    return () => cancelAnimationFrame(frame);
  }, [filled, firstRows]);
  const limit = firstRows ?? (filled || (project && phone && readPlace(project).offsets[readPlace(project).column]) ? undefined : 48);
  const rows = (group: Group) => groups[group].slice(0, limit).map(row => <TrackRow key={row.id} card={row} group={group} phone={phone} tight={group === "work" && room !== "wide"}
    now={group === "work" || group === "stands" || group === "asks" ? now : 0} open={ports.open} menu={ports.menu} onKey={ports.onKey} />);
  const head = (group: Exclude<Group, "later">, extra?: ReactNode) => <header className="cb-head" data-group={group}>
    <h2>{t(`tracks.${group}`)}<span>{groups[group].length}</span></h2>{extra}</header>;
  const queue = (group: "asks" | "stands" | "waits" | "new") => groups[group].length ? <section>{head(group)}<ul className="c2-queue">{rows(group)}</ul></section> : null;
  const first = <>{queue("asks")}{queue("stands")}</>;
  const later = <>{queue("waits")}{queue("new")}</>;
  const remaining = groups.later.length + (hidden ?? 0);
  const rest = remaining ? <button className="cb-link" data-expand-older={!more && groups.later.length ? "" : undefined} aria-expanded={groups.later.length > 0 ? more : undefined} type="button" onClick={event => {
    if (hidden && showHidden && !groups.later.length) showHidden(event.currentTarget);
    else expand(!more);
  }}>{t("tracks.later", { count: remaining })}</button> : null;
  const work = <div className="c2-center">
    {groups.work.length > 0 && <section className="c2-work">{head("work", rest)}<ul>{rows("work")}</ul></section>}
    {!groups.work.length && rest}
    {more && groups.later.length > 0 && <>
      <ul className="c2-queue">{rows("later")}</ul>
      {hidden && showHidden ? <button className="cb-link" type="button" onClick={event => showHidden(event.currentTarget)}>{t("kanban.hiddenAria", { count: hidden })}</button> : null}
    </>}
  </div>;
  const done = <section className="c2-done">{groups.done.length > 0 && <>{head("done")}<ul>{rows("done")}</ul></>}</section>;
  const close = () => { show(null); ports.close(); };
  const back = () => stage ? show(null) : close();
  return <div className="cb-page-root kb-viewer" data-device={phone ? "phone" : "desktop"} data-tracks="" onKeyDown={event => {
    if (event.key === "Escape" && card && !event.defaultPrevented && !document.querySelector('[role="menu"],[role="dialog"]')) {
      event.stopPropagation(); back();
    }
  }}>
    <div className="cb-board c2" ref={root} data-board="" data-narrow={narrow || undefined} data-tight={room !== "wide" || undefined}>
      {card && <OpenTrack key={card.id} card={card} ports={{ ...ports, close }} stageKey={stage} show={show} phone={phone} now={now} projectName={projectName} style={hue(card)} />}
      {phone || narrow ? !(phone && card) && <>
        <div className="cb-first">{first}</div>
        <span className="cb-later">{(["waits", "new"] as const).map(group => groups[group].length ? <button key={group} type="button" className="cb-link"
          onClick={() => root.current?.querySelector(`[data-group="${group}"]`)?.scrollIntoView()}>{t(`tracks.${group}`)} {groups[group].length}<ArrowDown aria-hidden /></button> : null)}</span>
        {work}{later}{done}
      </> : <><div className="c2-side">{first}{later}</div>{work}{done}</>}
    </div>
  </div>;
}
