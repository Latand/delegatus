"use client";

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";

import { clearDraftStorage, DraftAgentPane, newDraftId, readAttempt, setDraftText, type DraftHome, type DraftWindow } from "@/components/DraftAgentPane";
import type { SpawnAttempt } from "@/components/draftSpawn";
import { RoleFrameMark } from "@/components/RoleFrameMark";
import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { AgentWindow } from "@/components/kanban/AgentWindow";
import { CloseGlyph } from "@/components/kanban/kanbanGlyphs";
import { KanbanMenu, useOverlay } from "@/components/kanban/kanbanMenus";
import { ReaderPlacement, ReaderPortals, ReaderSlot, StopHostConfirm, type ReaderStop, type ReaderView } from "@/components/kanban/KanbanReaders";
import { openAgents, type OpenAgent } from "@/components/kanban/openAgents";
import { rememberOpenReader } from "@/components/kanban/readerMemory";
import { EntryBarTitle } from "@/components/mobile/MobileFocusView";
import { getMobileNav, topScreen } from "@/components/mobile/mobileNav";
import { MobileBarTitle, MobileShell, type MobileShellHost } from "@/components/mobile/MobileShell";
import { projectKey } from "@/components/projectModel";
import { pushTaskToast } from "@/components/tasks/taskToast";
import { useKeyboardInset } from "@/hooks/useComposer";
import { conversationIdentity, formatConversationHash } from "@/lib/accounts/identity";
import { useLocale } from "@/lib/i18n";
import { cleanTitle } from "@/lib/title";
import type { FileEntry } from "@/lib/types";

import { draftToOpen, readNewAgentDrafts, writeNewAgentDrafts, type NewAgentDraft } from "./newAgentDrafts";
import { ProjectLine, ProjectSheet, type NewAgentProject } from "./ProjectLine";

/**
 * «New agent» of the sidebar (docs/design/new-agent-window, variant 2): one
 * window over whatever is on screen, with one question field and the project
 * the agent starts in, the home folder while none is picked. From Send the
 * same window is the agent window every board has, with the launched
 * conversation in it. On the phone the question is a screen of the stack, and
 * the launched conversation's own screen takes its place.
 *
 * The launch is the board draft's own (`DraftAgentPane`), so its card lands on
 * the board of the folder it started in. A launch in flight stays mounted with
 * the window closed, and a press meanwhile opens a clean question.
 */
export interface NewAgentHandle { open: () => void }

export interface NewAgentHostProps {
  ref?: Ref<NewAgentHandle>;
  files: FileEntry[];
  /** The projects a person may pick, in the sidebar's order. */
  projects: readonly NewAgentProject[];
  projectName: (project: string) => string;
  /** The folder a board draft of that project starts in; "" while it is unknown. */
  projectFolder: (project: string) => string;
  now: number;
  phone: boolean;
  /** The phone's stack has the question's screen on top. */
  phoneScreen: boolean;
  mobileShell: MobileShellHost | null;
  /** The phone: the launched conversation's screen takes the question's place. */
  onPhoneLaunched: (file: FileEntry) => void;
}

const firstLine = (text: string) => cleanTitle(text.split("\n").find((line) => line.trim()) ?? "", 90);
const storage = () => { try { return window.localStorage; } catch { return null; } };

/** The launched conversation in the window, as the launch or the feed last had it. */
interface Launched { key: string; file: FileEntry; question: string }

export function NewAgentHost({ ref, files, projects, projectName, projectFolder, now, phone, phoneScreen, mobileShell, onPhoneLaunched }: NewAgentHostProps) {
  const { t } = useLocale();
  const [drafts, setDraftsState] = useState(readNewAgentDrafts);
  const [front, setFront] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const [launched, setLaunched] = useState<Launched | null>(null);
  const [attempts, setAttempts] = useState<ReadonlyMap<string, SpawnAttempt>>(() => new Map(drafts.flatMap(({ id }) => {
    const attempt = readAttempt(id);
    return attempt ? [[id, attempt] as const] : [];
  })));
  const shown = phone ? phoneScreen : opened;
  const placement = useMemo(() => new ReaderPlacement(), []);
  const parkRef = useCallback((park: HTMLDivElement | null) => placement.setPark(park), [placement]);
  const opener = useRef<HTMLElement | null>(null);
  const menu = useOverlay<{ kind: "actions" | "stop"; stop: ReaderStop }>();

  /* A launch settles after awaits and from the files feed, so its callbacks
     read what is true when they run. */
  const live = useRef({ drafts, front, shown, attempts, launched, phone });
  useLayoutEffect(() => { live.current = { ...live.current, front, shown, launched, phone }; });
  const setDrafts = useCallback((change: (drafts: readonly NewAgentDraft[]) => NewAgentDraft[]) => {
    const next = change(live.current.drafts);
    live.current.drafts = next;
    writeNewAgentDrafts(next);
    setDraftsState(next);
  }, []);
  const changeDraft = useCallback((id: string, change: Partial<NewAgentDraft>) => {
    setDrafts((current) => current.map((draft) => (draft.id === id ? { ...draft, ...change } : draft)));
  }, [setDrafts]);
  const dropDraft = useCallback((id: string) => {
    clearDraftStorage(id);
    setDrafts((current) => current.filter((draft) => draft.id !== id));
    const next = new Map(live.current.attempts);
    if (!next.delete(id)) return;
    live.current.attempts = next;
    setAttempts(next);
  }, [setDrafts]);

  /* Closing leaves the agent open on its own board, whose header («1 agent») brings it back. */
  const handToBoard = useCallback((file: FileEntry) => {
    rememberOpenReader(projectKey(file), conversationIdentity(file), file.path, storage());
  }, []);

  /** Puts the question to write in front: one that failed unseen, the one left unsent, or a clean one. */
  const bringQuestion = useCallback(() => {
    const found = draftToOpen(live.current.drafts, live.current.attempts);
    const draft = found ?? { id: newDraftId(), project: "" };
    if (!found) setDrafts((current) => [...current, draft]);
    else if (found.failed) changeDraft(found.id, { failed: false });
    live.current.front = draft.id;
    setFront(draft.id);
  }, [changeDraft, setDrafts]);

  useImperativeHandle(ref, () => ({
    open: () => {
      if (live.current.launched) handToBoard(live.current.launched.file);
      setLaunched(null);
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      bringQuestion();
      if (!live.current.phone) setOpened(true);
      else if (topScreen(getMobileNav().getState()).kind !== "new-agent") getMobileNav().push({ kind: "new-agent" });
    },
  }), [bringQuestion, handToBoard]);

  /* The phone's screen can come back without a press: a reload, or ‹ and Forward. */
  const frontDraft = drafts.find((draft) => draft.id === front) ?? null;
  const needsQuestion = phone && phoneScreen && !frontDraft;
  useEffect(() => {
    if (needsQuestion) bringQuestion();
  }, [needsQuestion, bringQuestion]);

  /* A question left behind. One whose launch needed the operator's look has
     had it: closing the window is the answer, as it is for a board's draft. */
  const wasShown = useRef(shown);
  useEffect(() => {
    const closed = wasShown.current && !shown;
    wasShown.current = shown;
    if (!closed) return;
    const id = live.current.front;
    live.current.front = null;
    setFront(null);
    if (id && live.current.attempts.get(id)?.phase === "attention") dropDraft(id);
  }, [shown, dropDraft]);

  const leave = useCallback(() => {
    if (live.current.phone) { getMobileNav().back(); return; }
    if (live.current.launched) handToBoard(live.current.launched.file);
    setLaunched(null);
    setOpened(false);
    const from = opener.current;
    opener.current = null;
    queueMicrotask(() => { if (from?.isConnected) from.focus({ preventScroll: true }); });
  }, [handToBoard]);
  /* The agent's own × and «Close all»: it leaves the open agents and keeps its card. */
  const closeAgent = useCallback(() => {
    live.current.launched = null;
    leave();
  }, [leave]);

  const onAttempt = useCallback((id: string, attempt: SpawnAttempt | null) => {
    const before = live.current.attempts.get(id) ?? null;
    if (before === attempt || !live.current.drafts.some((draft) => draft.id === id)) return;
    const next = new Map(live.current.attempts);
    if (attempt) next.set(id, attempt);
    else next.delete(id);
    live.current.attempts = next;
    setAttempts(next);
    /* Refused (the text is back in the field) or stopped for the operator's look. */
    const failed = attempt ? attempt.phase === "attention" && before?.phase !== "attention" : before !== null;
    if (!failed || (live.current.shown && live.current.front === id)) return;
    changeDraft(id, { failed: true });
    pushTaskToast("err", t("newAgent.notStarted"));
  }, [changeDraft, t]);

  const onSpawned = useCallback((id: string, file: FileEntry) => {
    /* The receipt and the feed both name the launch; the first one ends the draft. */
    if (!live.current.drafts.some((draft) => draft.id === id)) return;
    const question = firstLine(live.current.attempts.get(id)?.prompt ?? "") || file.title;
    const inFront = live.current.shown && live.current.front === id;
    dropDraft(id);
    if (!inFront) {
      if (!live.current.phone) handToBoard(file);
      return;
    }
    if (live.current.phone) { onPhoneLaunched(file); return; }
    setLaunched({ key: conversationIdentity(file), file, question });
  }, [dropDraft, handToBoard, onPhoneLaunched]);

  /* A question whose agent exists and did not start is asked again in a clean draft. */
  const retryLaunch = useCallback((file: FileEntry) => {
    const draft = { id: newDraftId(), project: projects.some((entry) => entry.project === projectKey(file)) ? projectKey(file) : "" };
    setDraftText(draft.id, file.spawn?.prompt ?? file.goal?.objective ?? "");
    setDrafts((current) => [...current, draft]);
    setLaunched(null);
    setFront(draft.id);
  }, [projects, setDrafts]);

  /* The feed's own copy once it carries the conversation; a poll that misses it keeps the last one. */
  const found = launched ? files.find((file) => conversationIdentity(file) === launched.key) : undefined;
  if (launched && found && found !== launched.file) setLaunched({ ...launched, file: found });
  /* Until the transcript exists a launch is named by its engine; the window keeps the question's words. */
  const agent = useMemo(() => (launched?.file.path.startsWith("spawn:") ? { ...launched.file, title: launched.question } : launched?.file ?? null), [launched]);

  const attempt = frontDraft ? attempts.get(frontDraft.id) ?? null : null;
  const unsent = !agent && !attempt;
  const title = attempt ? firstLine(attempt.prompt) || t("draft.imagesOnly") : t("legatus.rail.newAgent");
  const where = (project: string) => (project ? projectName(project) : t("newAgent.home"));

  /* Esc closes the window. An unsent question is kept, so the key works from
     its field too; a conversation's field keeps it, as on a board. */
  const desktopShown = shown && !phone;
  useEffect(() => {
    if (!desktopShown) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("[role='menu']")) return;
      if (!unsent && target?.closest?.("input, textarea, select, [contenteditable='true']")) return;
      const dialog = target?.closest?.("[role='dialog']");
      if (dialog && !dialog.hasAttribute("data-agent-window-frame")) return;
      event.preventDefault();
      leave();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [desktopShown, unsent, leave]);

  /* A draft kept mounted while the window was closed has no mount to take the
     cursor on; a conversation that took the draft's place gives it its composer. */
  const agentKey = launched?.key ?? null;
  const focusKey = !shown ? null : agentKey ?? front;
  useEffect(() => {
    if (!focusKey || (phone && agentKey)) return;
    let frame = 0;
    let tries = 0;
    const seek = () => {
      const active = document.activeElement;
      if (active && active !== document.body && active.closest("[data-agent-window-frame], [data-new-agent-screen]")) return;
      const field = placement.containerOf(focusKey)?.querySelector<HTMLTextAreaElement>("textarea:not(:disabled)");
      if (field) field.focus({ preventScroll: true });
      else if (++tries < 60) frame = requestAnimationFrame(seek);
    };
    seek();
    return () => cancelAnimationFrame(frame);
  }, [focusKey, agentKey, phone, placement]);

  const pick = (id: string, project: string) => {
    changeDraft(id, { project });
    /* After the list has closed: the phone's sheet gives the focus back to the control that opened it. */
    window.setTimeout(() => placement.containerOf(id)?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true }), 60);
  };
  /* What the spawn route says of the home folder; the list leaves out that folder's own project, which its first row is. */
  const [home, setHome] = useState<DraftHome>(undefined);
  const choices = useMemo(() => (home ? projects.filter((entry) => entry.project !== home.project) : projects), [projects, home]);

  const mounted = drafts.filter((draft) => (shown && draft.id === front) || attempts.has(draft.id) || draft.failed);
  const panes = mounted.map((draft) => (
    <DraftPortal
      key={draft.id}
      placement={placement}
      draft={draft}
      files={files}
      folder={draft.project ? projectFolder(draft.project) : ""}
      name={draft.project ? projectName(draft.project) : ""}
      projects={choices}
      phone={phone}
      home={home}
      onHome={setHome}
      onPick={pick}
      onAttempt={onAttempt}
      onClose={leave}
      onSpawned={onSpawned}
    />
  ));
  const park = <div hidden ref={parkRef} />;

  if (phone) {
    return (
      <>
        {shown && frontDraft ? (
          <PhoneScreen>
            <MobileShell
              screen="new-agent"
              back
              menu={false}
              host={mobileShell}
              title={attempt
                ? <EntryBarTitle entry={{ file: null, label: title, meta: t("newAgent.starting"), section: "drafts" }} offline={false} bump={null} starting />
                : <MobileBarTitle>{t("legatus.rail.newAgent")}</MobileBarTitle>}
              renderSheet={(name, close) => (name === "switch"
                ? <ProjectSheet project={frontDraft.project} home={home !== null} projects={choices} onPick={(project) => pick(frontDraft.id, project)} onClose={close} />
                : null)}
            >
              <ReaderSlot key={frontDraft.id} placement={placement} readerKey={frontDraft.id} />
            </MobileShell>
          </PhoneScreen>
        ) : null}
        {park}
        {panes}
      </>
    );
  }

  const windowKey = agent ? launched!.key : frontDraft?.id ?? null;
  const homeProject = home?.project ?? null;
  /* The reader is handed the project where a board hands it the card, so the list's second line says where the agent runs. */
  const views: ReaderView[] = agent
    ? [{ readerKey: launched!.key, file: agent, owner: { cardId: "new-agent", cardTitle: where(projectKey(agent) === homeProject || agent.cwd === "~" ? "" : projectKey(agent)), stage: null }, composerPrimary: true }]
    : [];
  const agents: OpenAgent[] = agent
    ? openAgents(t, views, [{ key: launched!.key }], now)
    : attempt ? [{ key: frontDraft!.id, name: title, card: where(frontDraft!.project), role: "neutral", tone: "accent", live: true, state: "waiting", stateWord: t("newAgent.starting") }] : [];
  const open = menu.open;

  return (
    <>
      <div className="kb" style={{ display: "contents" }} data-new-agent-window={shown ? (agent ? "agent" : attempt ? "starting" : "question") : undefined}>
        {shown && windowKey ? (
          <AgentWindow agents={agents} current={windowKey} pending={false} alone={unsent ? title : undefined} onJump={() => {}} onStep={() => {}} onClose={closeAgent} onCloseAll={closeAgent} onLeave={leave}>
            {agent ? <ReaderSlot key={windowKey} placement={placement} readerKey={windowKey} /> : (
              <div key={windowKey} className="reader-slot">
                <div className="reader conv new-agent" data-sent={attempt ? "" : undefined} role="region" aria-label={title} data-role-host="reader" data-role="neutral">
                  <div className="conv-head">
                    <div className="ch-row">
                      <RoleFrameMark role="neutral" />
                      <RoleAvatar role="neutral" size={26} />
                      {attempt ? <span className="ch-dot tone-accent live" aria-hidden="true" /> : null}
                      <span className="ch-title" title={title}>{title}</span>
                      <span className="spacer" />
                      <button type="button" className="icon-btn sm" data-reader-close={windowKey} aria-label={t("common.close")} title={t("common.close")} onClick={leave}><CloseGlyph /></button>
                    </div>
                    {attempt ? <div className="ch-meta"><span className="ch-state tone-accent">{t("newAgent.starting")}</span></div> : null}
                  </div>
                  <ReaderSlot placement={placement} readerKey={windowKey} />
                </div>
              </div>
            )}
          </AgentWindow>
        ) : null}
        {open && agent ? (open.value.kind === "stop"
          ? <StopHostConfirm file={agent} anchor={open.anchor} onClose={menu.close} />
          : (
            <KanbanMenu
              anchor={open.anchor}
              label={t("kanban.readerActions")}
              onClose={menu.close}
              items={[
                {
                  type: "item",
                  id: "copyLink",
                  label: t("kanban.readerCopyLink"),
                  onSelect: () => {
                    const link = `${location.origin}${location.pathname}${formatConversationHash(agent)}`;
                    void navigator.clipboard?.writeText(link).then(() => pushTaskToast("ok", t("kanban.linkCopied", { conversation: cleanTitle(agent.title ?? "", 48) })), () => undefined);
                  },
                },
                ...(open.value.stop.state === "hidden" ? [] : [{ type: "sep" as const }, {
                  type: "item" as const,
                  id: "stopHost",
                  label: t("task.kill"),
                  why: open.value.stop.state === "disabled" ? open.value.stop.reason : t("kanban.stopHostWhy"),
                  disabled: open.value.stop.state === "disabled",
                  onSelect: () => queueMicrotask(() => menu.setOpen({ anchor: open.anchor, value: { kind: "stop", stop: open.value.stop } })),
                }]),
              ]}
            />
          )) : null}
      </div>
      {park}
      {panes}
      <ReaderPortals
        placement={placement}
        readers={views}
        now={now}
        onClose={closeAgent}
        onLeave={leave}
        onMenu={(_key, anchor, stop) => menu.setOpen({ anchor, value: { kind: "actions", stop } })}
        onSpawnRetry={retryLaunch}
      />
    </>
  );
}

/** The phone's column, with the padding its conversation screen keeps where a keyboard covers the page. */
function PhoneScreen({ children }: { children: React.ReactNode }) {
  const keyboard = useKeyboardInset();
  return (
    <div data-new-agent-screen="" className="relative flex min-h-0 min-w-0 flex-1 flex-col" style={keyboard > 0 ? { paddingBottom: keyboard } : undefined}>
      {children}
    </div>
  );
}

/** One question, mounted once in a container of its own: the window and its absence only move it, so a launch in flight is never started over. */
function DraftPortal({ placement, draft, files, folder, name, projects, phone, home, onHome, onPick, onAttempt, onClose, onSpawned }: {
  placement: ReaderPlacement;
  draft: NewAgentDraft;
  files: FileEntry[];
  folder: string;
  name: string;
  projects: readonly NewAgentProject[];
  phone: boolean;
  home: DraftHome;
  onHome: (home: DraftHome) => void;
  onPick: (id: string, project: string) => void;
  onAttempt: (id: string, attempt: SpawnAttempt | null) => void;
  onClose: () => void;
  onSpawned: (id: string, file: FileEntry) => void;
}) {
  const { t } = useLocale();
  const { id, project } = draft;
  const container = placement.container(id);
  useLayoutEffect(() => {
    placement.adopt(id, container);
    return () => placement.release(id, container);
  }, [placement, id, container]);
  const reportAttempt = useCallback((attempt: SpawnAttempt | null) => onAttempt(id, attempt), [onAttempt, id]);
  const spawned = useCallback((file: FileEntry) => onSpawned(id, file), [onSpawned, id]);
  const windowed: DraftWindow = {
    cwd: folder,
    placeholder: t("newAgent.placeholder"),
    onAttempt: reportAttempt,
    home,
    onHome,
    lead: (
      <ProjectLine
        project={project}
        name={name}
        home={home !== null}
        projects={projects}
        phone={phone}
        onPick={(next) => onPick(id, next)}
        onOpenSheet={() => getMobileNav().openSheet("switch")}
      />
    ),
  };
  return createPortal(<DraftAgentPane draftId={id} project={project} files={files} window={windowed} onClose={onClose} onSpawned={spawned} />, container);
}
