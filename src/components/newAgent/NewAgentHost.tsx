"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import type { MobileSheetName } from "@/components/mobile/mobileNav";
import { MobileBarTitle, MobileShell, type MobileShellHost } from "@/components/mobile/MobileShell";
import { useKeyboardInset } from "@/hooks/useComposer";
import { conversationIdentity } from "@/lib/accounts/identity";
import { projectLabel } from "@/lib/displayNames";
import { useLocale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { clearDraftStorage, draftInFlight, newDraftId, reopenDraft, useDraftLaunch } from "../DraftAgentPane";
import { Z } from "../layers";
import { useModalLayer } from "../modalLayer";
import { projectDraftWorkingDirectory } from "../projectModel";
import { pushTaskToast } from "../tasks/taskToast";
import { AgentFace } from "./AgentFace";
import { FacesForm, type Picker } from "./FacesForm";
import { launchContext, questionToOpen, readNewAgentDrafts, writeNewAgentDrafts, type NewAgentDraft } from "./newAgentDrafts";
import { PhoneReceived, PhoneStartedConversation, PhoneStartedSheet, StartedConversation, startedTitle, StartedFacts, type Started } from "./StartedConversation";

type Pictures = readonly { base64: string; mime: string }[];
/** The launched conversation, with what only the window needs: the pictures a refusal gives back. */
interface Running extends Started { pictures: Pictures }

const RUNNING_KEY = "llvNewAgentRunning";
/** The conversation a reload of the phone's screen returns to. */
function readRunning(): Running | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(RUNNING_KEY) ?? "null") as Running | null;
    return value && typeof value.key === "string" && typeof value.file?.path === "string" && value.context && value.draft ? { ...value, pictures: [] } : null;
  } catch {
    return null;
  }
}
function writeRunning(running: Running | null) {
  try {
    if (running) sessionStorage.setItem(RUNNING_KEY, JSON.stringify({ ...running, pictures: [] }));
    else sessionStorage.removeItem(RUNNING_KEY);
  } catch {
    /* No storage: the conversation is on its board. */
  }
}

export interface NewAgentHostProps extends Picker {
  /** Counts the presses of New agent: each one asks a new question. */
  request: number;
  open: boolean;
  /** The phone: another screen lies over this one, which waits under it. */
  covered?: boolean;
  phone: boolean;
  mobileShell?: MobileShellHost | null;
  onClose: () => void;
}

/**
 * New agent of the sidebar and of the phone's project sheet
 * (docs/design/new-agent-window/clean-mode, look 1 «Faces»): one window where
 * a person asks a question and an agent starts, and where the conversation
 * then goes on. On the phone it is a screen of its own. Nothing is taken from
 * the page behind: the agent is the usual one and works in the home folder
 * until something else is picked. The launch is the board draft's own
 * (`useDraftLaunch`), so the conversation is an ordinary card of its project.
 *
 * Closed without a start, the window keeps its words for the next press. A
 * launch in flight goes on with the window closed; a refusal then says so in a
 * toast, and the next press shows the text again. Until the first press
 * nothing here is mounted and nothing is read.
 */
export function NewAgentHost({ request, open, covered = false, phone, mobileShell = null, onClose, ...picker }: NewAgentHostProps) {
  const { t } = useLocale();
  const [drafts, setDrafts] = useState<NewAgentDraft[]>(readNewAgentDrafts);
  const [front, setFront] = useState<string | null>(null);
  const [running, setRunning] = useState<Running | null>(null);
  /* A question once shown stays mounted for the page: attached images live in it alone. */
  const [opened, setOpened] = useState<number | null>(null);
  const [pictures] = useState(() => new Map<string, Pictures>());
  const wanted = open ? request : null;
  if (wanted !== opened) {
    setOpened(wanted);
    /* Open with nothing pressed yet: a reloaded phone screen goes on with its conversation. Any other opening asks anew. */
    const kept = phone && open && request === 0 ? readRunning() : null;
    setRunning(kept);
    if (open && !kept) {
      const next = questionToOpen(drafts);
      setDrafts(next.drafts);
      setFront(next.front.id);
    }
  }
  useEffect(() => writeNewAgentDrafts(drafts), [drafts]);
  /* A started question's fields are kept until its conversation leaves the window: a late failure asks again with them. */
  const spent = useRef<string | null>(null);
  useEffect(() => {
    const id = running?.draft.id ?? null;
    if (id || spent.current) writeRunning(running);
    if (spent.current && spent.current !== id) clearDraftStorage(spent.current);
    spent.current = id;
  }, [running]);

  const drop = useCallback((id: string) => {
    clearDraftStorage(id);
    setDrafts((current) => current.filter((draft) => draft.id !== id));
  }, [setDrafts]);
  /* A start answers long after its press, so it asks what is shown then. */
  const shown = useRef<string | null>(null);
  useEffect(() => { shown.current = open ? front : null; }, [open, front]);
  const started = useCallback((next: Running) => {
    const { id } = next.draft;
    if (id !== shown.current) { drop(id); return; }
    setDrafts((current) => current.filter((draft) => draft.id !== id));
    setFront(null);
    setRunning(next);
  }, [drop, setDrafts, setFront, setRunning]);
  const refused = useCallback(() => { pushTaskToast("err", t("nav.start.refused")); }, [t]);
  /** The launch ended before its agent worked: the same question again, with the reason under it. */
  const askAgain = useCallback((draft: NewAgentDraft, question: string, reason: string, images: Pictures) => {
    const next = { ...draft, id: newDraftId(), failed: reason };
    reopenDraft(draft.id, next.id, question);
    if (images.length) pictures.set(next.id, images);
    setDrafts((current) => [...current.filter(({ id }) => id !== draft.id), next]);
    setFront((current) => (shown.current === draft.id || current === null ? next.id : current));
  }, [pictures, setDrafts, setFront]);

  /* The feed's own copy once it carries the conversation; a poll that misses it keeps the last one. */
  const found = running ? picker.files.find((file) => conversationIdentity(file) === running.key) : undefined;
  if (running && found && found !== running.file) setRunning({ ...running, file: found });
  const failure = running?.file.path.startsWith("spawn:") && running.file.spawn?.state === "failed" ? running.file.spawn.error || t("draft.launchFailed") : null;
  const ended = useCallback((failed: Running, reason: string) => {
    spent.current = null;
    writeRunning(null);
    askAgain(failed.draft, failed.question, reason, failed.pictures);
    setRunning(null);
  }, [askAgain, setRunning]);

  const questions = drafts.filter(({ id }) => id === front || draftInFlight(id)).map((draft) => (
    <Question
      key={draft.id}
      draft={draft}
      picker={picker}
      shown={open && !covered && draft.id === front}
      phone={phone}
      mobileShell={mobileShell}
      pictures={pictures}
      onChange={(next) => setDrafts((current) => current.map((entry) => (entry.id === draft.id ? { ...entry, ...next } : entry)))}
      onStarted={started}
      onFailed={askAgain}
      onRefused={refused}
      onClose={onClose}
      onDrop={drop}
    />
  ));
  return (
    <>
      {questions}
      {running && failure ? <LateFailure running={running} reason={failure} onEnded={ended} /> : null}
      {running && open && !covered ? (
        phone ? <PhoneConversation running={running} host={mobileShell} /> : (
          <Frame label={startedTitle(running)} started onClose={onClose}><StartedConversation started={running} onClose={onClose} /></Frame>
        )
      ) : null}
    </>
  );
}

/** The agent stopped before its first word, after the window had gone on to the conversation. */
function LateFailure({ running, reason, onEnded }: { running: Running; reason: string; onEnded: (running: Running, reason: string) => void }) {
  useEffect(() => onEnded(running, reason), [running, reason, onEnded]);
  return null;
}

/** One question with its launch. It stays mounted while the launch is in flight, whether or not the window shows it. */
function Question({ draft, picker, shown, phone, mobileShell, pictures, onChange, onStarted, onFailed, onRefused, onClose, onDrop }: {
  draft: NewAgentDraft;
  picker: Picker;
  shown: boolean;
  phone: boolean;
  mobileShell: MobileShellHost | null;
  pictures: Map<string, Pictures>;
  onChange: (next: Partial<NewAgentDraft>) => void;
  onStarted: (running: Running) => void;
  onFailed: (draft: NewAgentDraft, question: string, reason: string, pictures: Pictures) => void;
  onRefused: () => void;
  onClose: () => void;
  onDrop: (id: string) => void;
}) {
  const { t } = useLocale();
  const { files, projectCatalog, projectCwds, projectDisplayNames } = picker;
  const { id, project } = draft;
  /* The folder a draft on the project's own board starts in. */
  const folder = useMemo(() => {
    if (!project) return "";
    const known = projectCwds?.[project];
    return projectDraftWorkingDirectory(files, project, projectCatalog, undefined, known ? [known] : [], "");
  }, [files, project, projectCatalog, projectCwds]);
  const latest = useRef<{ draft: NewAgentDraft; launch: ReturnType<typeof useDraftLaunch> | null; name: string }>({ draft, launch: null, name: "" });
  const spawned = useCallback((file: FileEntry) => {
    const { draft: asked, launch: held, name } = latest.current;
    const attempt = held?.attempt;
    onStarted({
      key: conversationIdentity(file),
      file,
      launchId: file.spawn?.launchId ?? attempt?.launchId ?? null,
      draft: asked,
      question: attempt?.request?.prompt ?? attempt?.prompt ?? file.spawn?.prompt ?? "",
      context: attempt?.request?.startContext ?? launchContext(asked.context, Boolean(asked.project)),
      engine: attempt?.engine ?? file.engine,
      projectName: asked.project ? name : "",
      owner: held?.member === false,
      pictures: attempt?.request?.images ?? [],
    });
  }, [onStarted]);
  const context = useMemo(() => launchContext(draft.context, Boolean(project)), [draft.context, project]);
  const launch = useDraftLaunch({ draftId: id, project, files, folder, onSpawned: spawned, startContext: context });
  const name = project ? projectLabel(t, project, files.find((file) => file.project === project)?.projectName, projectDisplayNames?.[project], projectCatalog.find((entry) => entry.project === project)?.displayName) : "";
  useLayoutEffect(() => { latest.current = { draft, launch, name }; });
  const { attempt } = launch;
  const sent = Boolean(attempt);
  const unproven = attempt?.phase === "attention";
  /* The server says this launch ended: nothing of it runs, so the question comes back. */
  const ended = unproven && attempt?.error ? attempt.error : null;
  /* The text came back, or the launch stopped for the operator's look, with nobody looking. */
  const before = useRef(sent);
  useEffect(() => {
    if (!shown && before.current && (!sent || unproven)) onRefused();
    before.current = sent && !unproven;
  }, [shown, sent, unproven, onRefused]);
  useEffect(() => {
    if (ended && attempt) onFailed(draft, attempt.request?.prompt ?? attempt.prompt, ended, attempt.request?.images ?? []);
  }, [ended, attempt, draft, onFailed]);
  const { attachments } = launch.composer;
  useEffect(() => {
    const kept = pictures.get(id);
    if (!kept) return;
    pictures.delete(id);
    attachments.replace(kept.map((image) => ({ ...image, preview: `data:${image.mime};base64,${image.base64}` })));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the pictures a failed launch gave back
  }, []);
  /* A launch that could not be confirmed was read with the window: the next press asks anew. */
  const wasShown = useRef(shown);
  useEffect(() => {
    if (wasShown.current && !shown && unproven) onDrop(id);
    wasShown.current = shown;
  }, [shown, unproven, id, onDrop]);
  if (!shown) return null;
  const form = (keyboard: boolean) => <FacesForm launch={launch} picker={picker} draft={draft} phone={phone} keyboard={keyboard} onChange={onChange} onClose={onClose} />;
  if (phone) {
    return (
      <PhoneScreen label={t("nav.newAgent")}>
        {(keyboard) => <MobileShell screen="new-agent" back menu={false} host={mobileShell} title={<MobileBarTitle>{t("nav.newAgent")}</MobileBarTitle>} renderSheet={ownSheet}>{form(keyboard)}</MobileShell>}
      </PhoneScreen>
    );
  }
  return <Frame label={t("nav.newAgent")} onClose={onClose}>{form(false)}</Frame>;
}

/** The form draws its own sheets; the shell keeps the page's. */
const ownSheet = () => null;

/** The desktop's window, held by its top edge, so it keeps its place and width when the agent starts and grows downwards. */
function Frame({ label, started = false, onClose, children }: { label: string; started?: boolean; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  /* Escape in the conversation's field leaves the field; the next one closes the window. */
  const escape = () => {
    const field = document.activeElement;
    if (started && field instanceof HTMLElement && panel.current?.contains(field) && field.matches("textarea, input, [contenteditable='true']")) panel.current.focus({ preventScroll: true });
    else onClose();
  };
  useModalLayer({ containerRef: panel, onClose: escape });
  /* The window opens on its field; the conversation's own field is there a moment after it. */
  useEffect(() => {
    let frame = 0;
    let tries = 0;
    const seek = () => {
      const field = panel.current?.querySelector<HTMLElement>("textarea:not(:disabled)");
      if (field) field.focus({ preventScroll: true });
      else if (++tries < 120 && panel.current?.ownerDocument.activeElement === panel.current) frame = requestAnimationFrame(seek);
    };
    seek();
    return () => cancelAnimationFrame(frame);
  }, []);
  return createPortal(
    <div className={`fixed inset-0 ${Z.modal} flex items-start justify-center overflow-y-auto px-4 pb-4 pt-[72px]`} data-nav-window-layer="new-agent">
      <div aria-hidden className="fixed inset-0 bg-canvas opacity-70" onClick={onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        data-nav-window="new-agent"
        data-started={started ? "" : undefined}
        className={`relative flex w-[560px] max-w-full flex-col overflow-hidden rounded-surface border border-border bg-raised shadow-2 outline-none ${started ? "h-[min(740px,max(360px,calc(100dvh-88px)))]" : "max-h-[max(420px,calc(100dvh-88px))]"}`}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** The phone's column, with the room a keyboard covers kept free under it. */
function PhoneScreen({ label, children }: { label: string; children: (keyboard: boolean) => ReactNode }) {
  const covered = useKeyboardInset();
  const screen = useRef<HTMLDivElement>(null);
  useEffect(() => {
    screen.current?.focus({ preventScroll: true });
    /* Left with nothing focused, the screen under it gets the focus on the bar's own button. */
    return () => {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) document.querySelector<HTMLElement>("[data-mobile2-open='projects'], [data-mobile2-back]")?.focus({ preventScroll: true });
      });
    };
  }, []);
  return (
    <div ref={screen} role="region" aria-label={label} tabIndex={-1} data-new-agent-screen="" className="relative flex min-h-0 min-w-0 flex-1 flex-col outline-none" style={covered > 0 ? { paddingBottom: covered } : undefined}>
      {children(covered > 0)}
    </div>
  );
}

function PhoneConversation({ running, host }: { running: Running; host: MobileShellHost | null }) {
  const title = startedTitle(running);
  return (
    <PhoneScreen label={title}>
      {() => (
        <MobileShell
          screen="new-agent"
          back
          host={host}
          barAction={<PhoneReceived />}
          title={(
            <span className="flex min-w-0 items-center gap-2">
              <AgentFace context={running.context} engine={running.engine} size={40} />
              <MobileBarTitle meta={<StartedFacts started={running} />}>{title}</MobileBarTitle>
            </span>
          )}
          renderSheet={(name: MobileSheetName, close) => (name === "card" || name === "menu"
            ? <PhoneStartedSheet started={running} name={name} attentionCount={host?.attentionCount ?? 0} onClose={close} />
            : null)}
        >
          <PhoneStartedConversation started={running} />
        </MobileShell>
      )}
    </PhoneScreen>
  );
}
