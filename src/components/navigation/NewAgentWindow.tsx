"use client";

import { ChevronDown, Folder } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { listedModels } from "@/lib/agent/models";
import { useLocale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { clearDraftStorage, draftInFlight, useDraftLaunch } from "../DraftAgentPane";
import { DraftLaunchStatus } from "../DraftLaunchStatus";
import { AGENT_LAUNCH_ENGINES, launchEngineLabel, openLaunchSignIn, type LaunchEngine } from "../draft/AgentLaunchControls";
import { EngineMark } from "../EngineMark";
import { WaitingPictures } from "../composer/WaitingPictures";
import { projectDraftWorkingDirectory } from "../projectModel";
import { pushTaskToast } from "../tasks/taskToast";
import { engineOffered } from "../team/projectAccountsClient";
import { DropMenu, type DropChoice } from "./DropMenu";
import { NavWindow } from "./NavWindow";
import { questionToOpen, readNewAgentDrafts, writeNewAgentDrafts, type NewAgentDraft } from "./newAgentDrafts";
import { sidebarOrder } from "./projectOrder";
import { useSidebarProjects, type SidebarProjectsInput } from "./useSidebarProjects";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
/** The picker's first row: no project, the home folder. */
const HOME = "home";

interface Picker extends SidebarProjectsInput {
  archivedProjects: ReadonlySet<string>;
  crownedProjects: ReadonlySet<string>;
}

/**
 * The sidebar's New agent (docs/design/navigation-rewrite/README.md): a
 * question, the project it runs in, the agent. Nothing is taken from the
 * screen behind: the project is the home folder until another is picked. The
 * launch is the board draft's own (`useDraftLaunch`).
 *
 * Closed without a start, the window keeps its words for the next press. A
 * launch in flight goes on with the window closed; a refusal then says so in a
 * toast, and the next press shows the text again.
 */
export function NewAgentHost({ open, onClose, onLaunched, ...picker }: Picker & {
  open: boolean;
  onClose: () => void;
  /** The agent exists: its conversation is opened on its project's board. */
  onLaunched: (file: FileEntry) => void;
}) {
  const { t } = useLocale();
  const [drafts, setDrafts] = useState<NewAgentDraft[]>(readNewAgentDrafts);
  const [front, setFront] = useState<string | null>(null);
  /* A question once shown stays mounted for the page: attached images live in it alone. */
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      const next = questionToOpen(drafts);
      setDrafts(next.drafts);
      setFront(next.front.id);
    }
  }
  useEffect(() => writeNewAgentDrafts(drafts), [drafts]);
  const drop = useCallback((id: string) => {
    clearDraftStorage(id);
    setDrafts((current) => current.filter((draft) => draft.id !== id));
  }, []);
  /* A start answers long after its press, so it asks what is shown then. */
  const shown = useRef<string | null>(null);
  useEffect(() => { shown.current = open ? front : null; }, [open, front]);
  const spawned = useCallback((id: string, file: FileEntry) => {
    drop(id);
    if (id !== shown.current) return;
    onClose();
    onLaunched(file);
  }, [drop, onClose, onLaunched]);
  const refused = useCallback(() => { pushTaskToast("err", t("nav.start.refused")); }, [t]);
  return drafts.filter(({ id }) => id === front || draftInFlight(id)).map((draft) => (
    <Question
      key={draft.id}
      draft={draft}
      picker={picker}
      shown={open && draft.id === front}
      onProject={(project) => setDrafts((current) => current.map((entry) => (entry.id === draft.id ? { ...entry, project } : entry)))}
      onSpawned={spawned}
      onRefused={refused}
      onClose={onClose}
      onDrop={drop}
    />
  ));
}

function Question({ draft, picker, shown, onProject, onSpawned, onRefused, onClose, onDrop }: {
  draft: NewAgentDraft;
  picker: Picker;
  shown: boolean;
  onProject: (project: string) => void;
  onSpawned: (id: string, file: FileEntry) => void;
  onRefused: () => void;
  onClose: () => void;
  onDrop: (id: string) => void;
}) {
  const { files, projectCatalog, projectCwds } = picker;
  const { id, project } = draft;
  /* The folder a draft on the project's own board starts in. */
  const folder = useMemo(() => {
    if (!project) return "";
    const known = projectCwds?.[project];
    return projectDraftWorkingDirectory(files, project, projectCatalog, undefined, known ? [known] : [], "");
  }, [files, project, projectCatalog, projectCwds]);
  const spawned = useCallback((file: FileEntry) => onSpawned(id, file), [id, onSpawned]);
  const launch = useDraftLaunch({ draftId: id, project, files, folder, onSpawned: spawned });
  const sent = Boolean(launch.attempt);
  const unproven = launch.attempt?.phase === "attention";
  /* The text came back, or the launch stopped for the operator's look, with nobody looking. */
  const before = useRef(sent);
  useEffect(() => {
    if (!shown && before.current && (!sent || unproven)) onRefused();
    before.current = sent && !unproven;
  }, [shown, sent, unproven, onRefused]);
  if (!shown) return null;
  return (
    <QuestionWindow
      launch={launch}
      picker={picker}
      project={project}
      onProject={onProject}
      onClose={() => {
        onClose();
        /* A launch that could not be confirmed was read: the next press asks anew. */
        if (unproven) onDrop(id);
      }}
    />
  );
}

function QuestionWindow({ launch: { attempt, attentionRef, blockedReason, composer, home, launch, member, phase, projectAccounts, send, signInFirst }, picker, project, onProject, onClose }: {
  launch: ReturnType<typeof useDraftLaunch>;
  picker: Picker;
  project: string;
  onProject: (project: string) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const { summaries, places } = useSidebarProjects(picker);
  const { archivedProjects, crownedProjects, fleet } = picker;
  const [menu, setMenu] = useState<{ of: "project" | "agent"; anchor: HTMLElement } | null>(null);
  const text = useSyncExternalStore(composer.subscribeText, composer.getText, composer.getText);
  const { attachInput, attachments, busy, fieldsDisabled, status } = composer;
  const sent = Boolean(attempt);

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
    ? summaries.find((summary) => summary.project === project)?.displayName ?? project
    : home === null ? t("nav.start.choose") : t("nav.start.home");

  const agentId = (engine: LaunchEngine, model: string) => `${engine}/${model}`;
  const agents = useMemo<(DropChoice & { engine: LaunchEngine; model: string })[]>(() => AGENT_LAUNCH_ENGINES
    /* A member starts only what the pool of their project holds. */
    .filter((engine) => !member || engine === launch.engine || ((engine === "claude" || engine === "codex") && projectAccounts && engineOffered(projectAccounts.engines[engine])))
    .flatMap((engine) => listedModels(engine, engine === launch.engine ? launch.model : null).map((model) => ({
      id: agentId(engine, model.id), label: `${launchEngineLabel(engine)} ${model.label}`, engine, model: model.id,
      checked: engine === launch.engine && model.id === launch.model, lead: <EngineMark engine={engine} size={12} />,
    }))), [launch.engine, launch.model, member, projectAccounts]);
  const agentName = agents.find((agent) => agent.checked)?.label ?? `${launchEngineLabel(launch.engine)} ${launch.model}`;

  const ready = !fieldsDisabled && !busy && (signInFirst || (!blockedReason && !composer.attachmentsBlocked && (text.trim() || attachments.images.length)));
  const start = () => {
    if (signInFirst) openLaunchSignIn(signInFirst);
    else if (ready) void send();
  };
  const pick = (of: "project" | "agent", label: string, value: string, lead: ReactNode) => (
    <div className="flex items-center gap-2 text-ui">
      <span className="w-14 shrink-0 text-secondary">{label}</span>
      <button
        type="button"
        data-pick={of}
        aria-haspopup="menu"
        aria-expanded={menu?.of === of}
        aria-label={`${label}: ${value}`}
        disabled={fieldsDisabled}
        onClick={(event) => setMenu(menu?.of === of ? null : { of, anchor: event.currentTarget })}
        className={`flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-control border border-border bg-canvas px-2.5 text-left hover:border-strong disabled:opacity-60 ${FOCUS}`}
      >
        {lead}
        <span className="min-w-0 flex-1 py-1 leading-4 [overflow-wrap:anywhere]">{value}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
      </button>
    </div>
  );
  const said = "text-ui leading-[18px] [overflow-wrap:anywhere]";
  return (
    <NavWindow title={t("nav.newAgent")} marker="new-agent" onClose={onClose}>
      <form className="flex min-w-0 flex-col gap-3" onSubmit={(event) => { event.preventDefault(); start(); }}>
        <textarea
          ref={attachInput}
          rows={4}
          data-start-question=""
          value={sent ? attempt!.prompt : text}
          disabled={fieldsDisabled}
          placeholder={t("nav.start.question")}
          aria-label={t("nav.start.question")}
          onChange={(event) => composer.setText(event.target.value)}
          onPaste={(event) => {
            const pasted = Array.from(event.clipboardData.files);
            if (!pasted.length) return;
            event.preventDefault();
            attachments.addFiles(pasted);
          }}
          onKeyDown={(event) => {
            /* The composers' own rule: Enter starts, Shift+Enter makes a line. */
            if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            start();
          }}
          className="max-h-[40vh] resize-none rounded-control border border-border bg-canvas px-3 py-2 text-body outline-none [field-sizing:content] min-h-[104px] placeholder:text-muted focus:border-accent disabled:text-secondary"
        />
        {/* The tray is drawn by the message field's rules, so it stands in a field's root. */}
        {attachments.attachments.length ? (
          <div className="fld">
            <WaitingPictures phone={false} attachments={attachments.attachments} onRemove={attachments.remove} onRetry={attachments.retry} onClearAll={attachments.clearAll} />
          </div>
        ) : null}
        {pick("project", t("nav.start.project"), projectName, <Folder className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />)}
        {pick("agent", t("nav.start.agent"), agentName, <EngineMark engine={launch.engine} size={12} />)}
        {sent && (phase === "booting-slow" || phase === "confirming-slow" || phase === "attention" || attempt?.error)
          ? <DraftLaunchStatus ref={attentionRef} phase={phase} error={attempt?.error ?? null} />
          : status?.kind === "err" ? <p role="alert" data-start-error="" className={`${said} text-danger`}>{status.text}</p>
            : !sent && blockedReason ? <p data-start-blocked="" className={`${said} text-secondary`}>{blockedReason}</p> : null}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className={`h-8 rounded-control px-3 text-ui text-secondary hover:text-primary ${FOCUS}`}>{t("common.cancel")}</button>
          <button type="submit" data-start-agent="" disabled={!ready} className={`h-8 rounded-control bg-brand px-3.5 text-ui font-semibold text-on-brand hover:opacity-90 disabled:opacity-50 ${FOCUS}`}>
            {sent ? t("nav.start.sending") : signInFirst ? t("launch.signInFirst", { engine: launchEngineLabel(signInFirst.engine) }) : t("nav.start.send")}
          </button>
        </div>
      </form>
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
            if (menu.of === "project") { onProject(picked === HOME ? "" : picked); return; }
            const agent = agents.find((choice) => choice.id === picked);
            if (!agent) return;
            if (agent.engine !== launch.engine) launch.setEngine(agent.engine);
            launch.setModel(agent.model);
          }}
        />
      ) : null}
    </NavWindow>
  );
}
