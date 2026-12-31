"use client";

import { ChevronDown, Folder } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { roleNameById } from "@/components/builderCopy";
import { MobileSheet, MobileSheetRow } from "@/components/mobile/MobileSheet";
import { useMobileNav, useMobileNavStore, type MobileSheetName } from "@/components/mobile/mobileNav";
import { listedModels } from "@/lib/agent/models";
import { MEMORY_ROLES, type StartContext } from "@/lib/agent/startContext";
import { projectLabel } from "@/lib/displayNames";
import { useLocale } from "@/lib/i18n";

import type { useDraftLaunch } from "../DraftAgentPane";
import { DraftLaunchStatus } from "../DraftLaunchStatus";
import { AGENT_LAUNCH_ENGINES, launchEngineLabel, openLaunchSignIn, type LaunchEngine } from "../draft/AgentLaunchControls";
import { EngineMark } from "../EngineMark";
import { WaitingPictures } from "../composer/WaitingPictures";
import { DropMenu, type DropChoice } from "../navigation/DropMenu";
import { sidebarOrder } from "../navigation/projectOrder";
import { useSidebarProjects, type SidebarProjectsInput } from "../navigation/useSidebarProjects";
import { engineOffered } from "../team/projectAccountsClient";
import { AgentFace, cleanEngineOf } from "./AgentFace";
import type { NewAgentDraft } from "./newAgentDrafts";
import { ReadingList } from "./ReadingList";
import { ContentsLine, FOCUS, PartRows, RepositoryRow, type StartContents } from "./startParts";
import { useStartRules } from "./useStartRules";

/** The picker's first row: no project, the home folder. */
const HOME = "home";

export interface Picker extends SidebarProjectsInput {
  archivedProjects: ReadonlySet<string>;
  crownedProjects: ReadonlySet<string>;
}

/** Whether the page is lower than `px`: a small window, or the phone with its keyboard open. */
function useLowerThan(px: number): boolean {
  const query = `(max-height: ${px}px)`;
  return useSyncExternalStore(
    (tell) => { const list = window.matchMedia?.(query); list?.addEventListener?.("change", tell); return () => list?.removeEventListener?.("change", tell); },
    () => window.matchMedia?.(query).matches ?? false,
    () => false,
  );
}

/**
 * The two figures at the head of the window: the usual agent and a clean one
 * of the chosen engine. The chosen one steps forward, and under a clean start
 * the roles stand in a row of costumes: a press dresses the figure, a second
 * press undresses it. `low`: the figures shrink into one line.
 */
function Figures({ context, engine, costumes, low, phone, disabled, onChange }: {
  context: StartContext;
  engine: string;
  /** Reading a role's memory is the owner's alone. */
  costumes: boolean;
  low: boolean;
  phone: boolean;
  disabled: boolean;
  onChange: (next: Partial<StartContext>) => void;
}) {
  const { t } = useLocale();
  const group = useRef<HTMLDivElement>(null);
  const title = phone ? null : <h2 className="min-w-0 flex-1 text-title font-semibold leading-[22px]">{t("nav.newAgent")}</h2>;
  /* The arrows move the choice, as in every radio group. */
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (disabled || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    onChange({ clean: !context.clean });
    group.current?.querySelector<HTMLElement>(`[data-start-figure="${context.clean ? "usual" : "clean"}"]`)?.focus({ preventScroll: true });
  };
  const figure = (clean: boolean) => {
    const chosen = context.clean === clean;
    return (
      <button
        type="button"
        role="radio"
        aria-checked={chosen}
        tabIndex={chosen ? 0 : -1}
        data-start-figure={clean ? "clean" : "usual"}
        disabled={disabled}
        onClick={() => onChange({ clean })}
        className={`flex items-center rounded-surface ${low ? `h-11 gap-2 px-3 ${phone ? "flex-1 justify-center" : ""}` : "flex-1 flex-col gap-1.5 pb-2.5 pt-3"} ${chosen ? "bg-raised shadow-1" : "hover:bg-sunken"} ${FOCUS}`}
      >
        <span className={chosen ? "" : "opacity-55 grayscale"}><AgentFace context={{ clean, role: chosen ? context.role : null }} engine={engine} size={low ? 32 : 72} /></span>
        <span className={`text-body leading-5 ${chosen ? "font-semibold" : "text-secondary"}`}>{t(clean ? "nav.start.clean" : "nav.start.usual")}</span>
      </button>
    );
  };
  return (
    <div className={`flex shrink-0 flex-col bg-canvas ${low ? "gap-2" : "gap-3"} ${phone ? `px-4 ${low ? "py-2" : "py-3"}` : "border-b border-border px-4 pb-3 pt-4"}`}>
      {low ? null : title}
      <div className="flex items-center gap-2">
        {low ? title : null}
        <div ref={group} role="radiogroup" aria-label={t("nav.start.who")} onKeyDown={onKeyDown} className={`flex gap-2 ${low && !phone ? "" : "flex-1"}`}>
          {figure(false)}
          {figure(true)}
        </div>
      </div>
      {context.clean && costumes ? (
        <div className="flex items-center gap-2">
          <span aria-live="polite" className="w-[72px] shrink-0 text-ui leading-4 text-secondary">{context.role ? <b className="font-semibold text-primary">{roleNameById(t, context.role)}</b> : t("nav.start.role")}</span>
          <div role="group" aria-label={t("nav.start.role")} data-start-roles="" className="flex flex-1 justify-between">
            {MEMORY_ROLES.map((role) => {
              const worn = role === context.role;
              const name = roleNameById(t, role);
              return (
                <button key={role} type="button" data-role-choice={role} aria-pressed={worn} aria-label={name} title={name} disabled={disabled} onClick={() => onChange({ role: worn ? null : role })}
                  className={`grid place-items-center rounded-control border ${phone ? "h-11 w-9" : "h-10 w-10"} ${worn ? "border-accent bg-raised" : "border-transparent hover:bg-raised"} ${FOCUS}`}>
                  <RoleAvatar role={role} size={phone ? 30 : 32} />
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** A row of the phone's lists, with the product's own mark of the current choice. */
function ChoiceSheet({ name, title, choices, onPick, onClose }: { name: MobileSheetName; title: string; choices: readonly DropChoice[]; onPick: (id: string) => void; onClose: () => void }) {
  return (
    <MobileSheet name={name} title={title} onClose={onClose}>
      {choices.map((choice) => (
        <MobileSheetRow
          key={choice.id}
          icon={choice.lead}
          label={choice.note ? <span className="flex min-w-0 flex-col"><span>{choice.label}</span><span className="text-label text-muted">{choice.note}</span></span> : choice.label}
          checked={choice.checked}
          attrs={{ "data-start-choice": choice.id }}
          onSelect={() => { onClose(); onPick(choice.id); }}
        />
      ))}
    </MobileSheet>
  );
}

/** The phone's lists are sheets, each an entry of its history, so Back closes them. */
export function PhoneSheets({ render }: { render: (name: MobileSheetName, close: () => void) => ReactNode }) {
  const nav = useMobileNavStore();
  const { sheet } = useMobileNav();
  return sheet ? render(sheet, () => nav.closeSheet()) : null;
}

/**
 * The form of the New agent window (docs/design/new-agent-window/clean-mode,
 * look 1): who answers, one question, the project and the agent, and one line
 * that says what the agent receives and opens into the list. The desktop's
 * window and the phone's screen draw the same form.
 */
export function FacesForm({ launch: { attempt, attentionRef, blockedReason, composer, cwd, home, launch, member, phase, projectAccounts, send, signInFirst }, picker, draft, phone, keyboard = false, onChange, onClose }: {
  launch: ReturnType<typeof useDraftLaunch>;
  picker: Picker;
  draft: NewAgentDraft;
  phone: boolean;
  /** The phone's keyboard covers part of the screen. */
  keyboard?: boolean;
  onChange: (next: Partial<NewAgentDraft>) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const nav = useMobileNavStore();
  const { project, context } = draft;
  const { summaries, places } = useSidebarProjects(picker);
  const { archivedProjects, crownedProjects, fleet } = picker;
  const [menu, setMenu] = useState<{ of: "project" | "agent"; anchor: HTMLElement } | null>(null);
  const [open, setOpen] = useState(false);
  const [folded, setFolded] = useState(false);
  const text = useSyncExternalStore(composer.subscribeText, composer.getText, composer.getText);
  const { attachInput, attachments, busy, fieldsDisabled, status } = composer;
  const sent = Boolean(attempt);
  const { engine } = launch;
  const lowPage = useLowerThan(620);
  /* The big figures leave when the page is too low for them and the open list together. */
  const small = useLowerThan(open ? 860 : 660);
  const low = phone ? lowPage || keyboard : small;

  const setContext = (next: Partial<StartContext>) => {
    /* Only Claude and Codex can start clean, so another engine gives way. */
    if (next.clean && engine !== cleanEngineOf(engine)) launch.setEngine(cleanEngineOf(engine));
    onChange({ context: { ...context, ...next } });
  };
  const contents = useMemo<StartContents>(() => ({ context, engine, inRepository: Boolean(project) }), [context, engine, project]);
  const reading = useStartRules(member || sent ? null : { engine, cwd, project, context });

  const projects = useMemo<DropChoice[]>(() => {
    /* The home folder is the first row already; a person who may not start an agent there is not offered it. */
    const offered = summaries.filter((summary) => !archivedProjects.has(summary.project) && summary.project !== home?.project);
    const { first, rest } = sidebarOrder(offered, crownedProjects, fleet);
    return [
      ...(home === null ? [] : [{ id: HOME, label: t("nav.start.home"), checked: !project }]),
      ...[...first, ...rest].map((summary) => ({ id: summary.project, label: summary.displayName, note: places.get(summary.project) ?? null, checked: summary.project === project })),
    ];
  }, [summaries, archivedProjects, crownedProjects, fleet, home, places, project, t]);
  const projectName = project
    ? projectLabel(t, project, summaries.find((summary) => summary.project === project)?.displayName)
    : home === null ? t("nav.start.choose") : t("nav.start.home");

  const agents = useMemo<(DropChoice & { engine: LaunchEngine; model: string })[]>(() => AGENT_LAUNCH_ENGINES
    .filter((option) => !context.clean || option === "claude" || option === "codex")
    /* A member starts only what the pool of their project holds. */
    .filter((option) => !member || option === engine || ((option === "claude" || option === "codex") && projectAccounts && engineOffered(projectAccounts.engines[option])))
    .flatMap((option) => listedModels(option, option === engine ? launch.model : null).map((model) => ({
      id: `${option}/${model.id}`, label: `${launchEngineLabel(option)} ${model.label}`, engine: option, model: model.id,
      checked: option === engine && model.id === launch.model, lead: <EngineMark engine={option} size={12} />,
    }))), [context.clean, engine, launch.model, member, projectAccounts]);
  const agentName = agents.find((agent) => agent.checked)?.label ?? `${launchEngineLabel(engine)} ${launch.model}`;
  const pickProject = (id: string) => onChange({ project: id === HOME ? "" : id });
  const pickAgent = (id: string) => {
    const agent = agents.find((choice) => choice.id === id);
    if (!agent) return;
    if (agent.engine !== engine) launch.setEngine(agent.engine);
    launch.setModel(agent.model);
  };

  const ready = !fieldsDisabled && !busy && (signInFirst || (!blockedReason && !composer.attachmentsBlocked && (text.trim() || attachments.images.length)));
  const sendNow = useRef(send);
  useLayoutEffect(() => { sendNow.current = send; });
  /* A rule still being typed goes in with the start, and stays with a question that is put away. */
  const settleRule = () => flushSync(() => { const field = document.activeElement; if (field instanceof HTMLElement && field.matches("[data-rule-field]")) field.blur(); });
  const start = () => {
    if (signInFirst) { openLaunchSignIn(signInFirst); return; }
    if (!ready) return;
    settleRule();
    onChange({ failed: undefined });
    void sendNow.current();
  };
  /* The fields are locked while the agent starts, so the focus waits on the window, and a refusal gives it back to the question. */
  const form = useRef<HTMLFormElement>(null);
  const wasSent = useRef(sent);
  useEffect(() => {
    if (wasSent.current === sent) return;
    wasSent.current = sent;
    const held = form.current?.closest<HTMLElement>("[data-nav-window], [data-new-agent-screen]");
    const active = document.activeElement;
    if (active && active !== document.body && active !== held && !active.matches(":disabled")) return;
    if (sent || phone) held?.focus({ preventScroll: true });
    else form.current?.querySelector<HTMLElement>("[data-start-question]")?.focus({ preventScroll: true });
  }, [sent, phone]);
  /* The press leaves the focus where it is, so nothing above the buttons moves between press and release. */
  const holdFocus = { onMouseDown: (event: { preventDefault(): void }) => event.preventDefault() };

  const sheets = (name: MobileSheetName, close: () => void): ReactNode => {
    if (name === "switch") return <ChoiceSheet name={name} title={t("nav.start.project")} choices={projects} onPick={pickProject} onClose={close} />;
    if (name === "model") return <ChoiceSheet name={name} title={t("nav.start.agent")} choices={agents} onPick={pickAgent} onClose={close} />;
    if (name === "card") {
      return (
        <MobileSheet name={name} title={t("nav.start.agentGets")} onClose={close}>
          <div className="px-4 pb-4"><PartRows contents={contents} reading={reading} phone disabled={fieldsDisabled} onChange={setContext} /></div>
        </MobileSheet>
      );
    }
    return null;
  };

  const pick = (of: "project" | "agent", label: string, value: string, lead: ReactNode) => {
    const control = (
      <button
        type="button"
        data-pick={of}
        aria-haspopup={phone ? "dialog" : "menu"}
        aria-expanded={menu?.of === of}
        aria-label={`${label}: ${value}`}
        disabled={fieldsDisabled}
        onClick={(event) => {
          if (phone) nav.openSheet(of === "project" ? "switch" : "model");
          else setMenu(menu?.of === of ? null : { of, anchor: event.currentTarget });
        }}
        className={`flex min-w-0 flex-1 items-center gap-2 rounded-control border border-border bg-canvas px-2.5 text-left text-ui hover:border-strong disabled:opacity-60 max-sm:bg-card ${phone ? "min-h-11" : "min-h-8"} ${FOCUS}`}
      >
        {lead}
        <span className="min-w-0 flex-1 py-1 leading-4 [overflow-wrap:anywhere]">{value}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
      </button>
    );
    /* The phone's open keyboard leaves no room for the names; the control's own label still says them. */
    return phone && low ? control : <div className="flex min-w-0 items-center gap-2 text-ui"><span className="w-14 shrink-0 text-secondary">{label}</span>{control}</div>;
  };

  const said = "text-ui leading-[18px] [overflow-wrap:anywhere]";
  const reason = status?.kind === "err" ? status.text : draft.failed;
  const field = (
    <>
      <textarea
        ref={attachInput}
        rows={4}
        data-start-question=""
        value={sent ? attempt!.prompt : text}
        disabled={fieldsDisabled}
        placeholder={t("nav.start.question")}
        aria-label={t("nav.start.question")}
        aria-describedby={reason ? "new-agent-reason" : undefined}
        aria-invalid={reason && !sent ? true : undefined}
        onChange={(event) => composer.setText(event.target.value)}
        onPaste={(event) => {
          const pasted = Array.from(event.clipboardData.files);
          if (!pasted.length) return;
          event.preventDefault();
          attachments.addFiles(pasted);
        }}
        onKeyDown={(event) => {
          /* The composers' own rule: Enter starts, Shift+Enter makes a line. The phone's Enter makes a line, as in its composer. */
          if (phone || event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          start();
        }}
        className={`shrink-0 resize-none rounded-control border border-border bg-canvas px-3 py-2 text-body leading-5 outline-none placeholder:text-muted focus:border-accent disabled:text-secondary max-sm:bg-card ${
          phone ? low ? "grow basis-[72px]" : "min-h-[120px] flex-1" : small ? "h-16" : "max-h-[30dvh] min-h-[104px] [field-sizing:content]"}`}
      />
      {/* The tray is drawn by the message field's rules, so it stands in a field's root. */}
      {attachments.attachments.length ? (
        <div className="fld shrink-0">
          <WaitingPictures phone={phone} attachments={attachments.attachments} onRemove={attachments.remove} onRetry={attachments.retry} onClearAll={attachments.clearAll} />
        </div>
      ) : null}
      {sent && (phase === "booting-slow" || phase === "confirming-slow" || phase === "attention" || attempt?.error)
        ? <DraftLaunchStatus ref={attentionRef} phase={phase} error={attempt?.error ?? null} />
        : sent ? null
          : reason ? <p id="new-agent-reason" role="alert" data-start-error="" className={`${said} shrink-0 text-danger`}>{reason}</p>
            : blockedReason ? <p data-start-blocked="" className={`${said} shrink-0 text-secondary`}>{blockedReason}</p> : null}
    </>
  );
  const pickers = (
    <>
      {pick("project", t("nav.start.project"), projectName, <Folder className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />)}
      {pick("agent", t("nav.start.agent"), agentName, <EngineMark engine={engine} size={12} />)}
    </>
  );
  /* The third line of the form: what goes in, opened in its own place, and on
     the phone in a sheet. The repository's switch stands under it either way. */
  const repository = context.clean && Boolean(project);
  const unfolded = open && !phone;
  /* A low window squeezes the open list down to four of its rows, and a shorter list keeps its own height. */
  const rows = 3 + (context.clean && context.role ? 1 : 0) + (project ? 1 : 0) + context.rules.length;
  const gets = (
    <div className={`flex gap-2 text-ui ${unfolded ? "" : "shrink-0"}`} style={unfolded ? { minHeight: Math.min(150, rows * 32 + 2) } : undefined}>
      <span className={`w-14 shrink-0 text-secondary ${phone ? "pt-3.5" : "pt-2"}`}>{t("nav.start.gets")}</span>
      <div data-start-gets="" className="flex min-h-0 min-w-0 flex-1 flex-col rounded-control border border-border bg-canvas max-sm:bg-card">
        {unfolded
          ? <ReadingList><PartRows contents={contents} reading={reading} phone={false} withRepository={!repository} disabled={fieldsDisabled} onChange={setContext} onFold={() => { setOpen(false); setFolded(true); }} /></ReadingList>
          : <ContentsLine contents={contents} phone={phone} focused={folded} onOpen={() => (phone ? nav.openSheet("card") : setOpen(true))} />}
        {repository ? <div className="shrink-0 border-t border-border px-2.5"><RepositoryRow contents={contents} phone={phone} disabled={fieldsDisabled} onChange={setContext} /></div> : null}
      </div>
    </div>
  );
  const figures = <Figures context={context} engine={engine} costumes={!member} low={low} phone={phone} disabled={fieldsDisabled} onChange={setContext} />;
  const startButton = (
    <button type="submit" data-start-agent="" disabled={!ready} {...holdFocus}
      className={`shrink-0 rounded-control bg-brand font-semibold text-on-brand hover:opacity-90 disabled:opacity-50 ${phone ? "h-11 w-full text-body" : "h-8 px-3.5 text-ui"} ${FOCUS}`}>
      {sent ? t("nav.start.sending") : signInFirst ? t("launch.signInFirst", { engine: launchEngineLabel(signInFirst.engine) }) : t("nav.start.send")}
    </button>
  );
  const onSubmit = (event: { preventDefault(): void }) => { event.preventDefault(); start(); };

  if (phone) {
    return (
      <>
      <form ref={form} data-start-form="" data-low={low ? "" : undefined} className="flex min-h-0 min-w-0 flex-1 flex-col bg-card" onSubmit={onSubmit}>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-y-contain">
          {figures}
          <div className={`flex flex-1 flex-col gap-2 px-4 ${low ? "py-2" : "py-3"}`}>
            {field}
            <div className={low ? "grid shrink-0 grid-cols-2 gap-2" : "contents"}>{pickers}</div>
            {gets}
          </div>
        </div>
        <div className="shrink-0 border-t border-border bg-card px-4 pb-[max(8px,env(safe-area-inset-bottom))] pt-2">{startButton}</div>
      </form>
      <PhoneSheets render={sheets} />
      </>
    );
  }
  return (
    <form ref={form} data-start-form="" data-low={low ? "" : undefined} className="flex min-h-0 min-w-0 flex-col gap-3" onSubmit={onSubmit}>
      {figures}
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-4 [scrollbar-width:thin]">
        {field}
        <div className="grid shrink-0 grid-cols-2 gap-3">{pickers}</div>
        {gets}
      </div>
      <div className="flex shrink-0 justify-end gap-2 px-4 pb-4 pt-1">
        <button type="button" {...holdFocus} onClick={() => { settleRule(); onClose(); }} className={`h-8 rounded-control px-3 text-ui text-secondary hover:text-primary ${FOCUS}`}>{t("common.cancel")}</button>
        {startButton}
      </div>
      {menu ? (
        <DropMenu
          anchor={menu.anchor}
          label={t(menu.of === "project" ? "nav.start.project" : "nav.start.agent")}
          width={menu.anchor.offsetWidth}
          of={menu.of === "agent" ? "agent" : "project"}
          choices={menu.of === "agent" ? agents : projects}
          onClose={(back) => { setMenu(null); if (back) menu.anchor.focus(); }}
          onPick={(picked) => {
            setMenu(null);
            menu.anchor.focus();
            if (menu.of === "project") pickProject(picked);
            else pickAgent(picked);
          }}
        />
      ) : null}
    </form>
  );
}
