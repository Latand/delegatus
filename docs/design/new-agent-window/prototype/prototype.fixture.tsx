"use client";

/*
 * Prototype: «Новий агент» in the sidebar opens one window with one question
 * field, and the agent's conversation goes on in that window (README.md).
 *
 * Every surface is the product's own over invented data: the sidebar
 * (`ProjectRail`) and the phone's project sheet (`MobileProjectSheet`) with the
 * real «Новий агент» row, the Overview (`OverviewBoard`), the agent window
 * (`AgentWindow`), the launch form a board draft uses today (`DraftAgentPane`)
 * and the conversation (`ReaderPortals` / `BranchPane`). What the prototype
 * adds: the project line above the field, the window's host, and the words in
 * `WORDS`.
 *
 *   ?variant=1|2|3   1 the project opened last, named and changeable
 *                    2 a project picker to fill in first
 *                    3 no choice: the agent starts in the home folder
 *   &launch=hold     the launch never answers (the frame «starting»)
 *   &launch=refused  the launch is refused
 *   &theme=light|dark
 *
 * The page opens on the Overview and is worked by hand: press «Новий агент»,
 * type, send, close.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { Check, ChevronDown } from "lucide-react";

import { setLocale, translate, useLocale } from "@/lib/i18n";
import { uk } from "@/lib/i18n/uk";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry, ProjectCatalogEntry } from "@/lib/types";
import { conversationIdentity } from "@/lib/accounts/identity";
import { setRuntimeUiEnabledForTests } from "@/hooks/runtimeBus";
import type { LogTailState } from "@/hooks/useLogTail";
import { useKeyboardInset } from "@/hooks/useComposer";
import { useIsMobile } from "@/hooks/useIsMobile";
import { BranchPane } from "@/components/BranchPane";
import { clearDraftStorage, DraftAgentPane, resolveSystemDraftCwd, setDraftCwd } from "@/components/DraftAgentPane";
import { setLogFeedDependenciesForTests } from "@/components/logFeedDependencies";
import { OverviewBoard } from "@/components/OverviewBoard";
import { createOverviewGroups } from "@/components/overviewGroups";
import { OVERVIEW } from "@/components/projectModel";
import { ProjectRail } from "@/components/ProjectRail";
import { RoleFrameMark } from "@/components/RoleFrameMark";
import { ConversationRoleScope, RoleAvatar } from "@/components/brand/RoleAvatar";
import { SELECT_RECIPE, SELECT_RECIPE_ROOMY } from "@/components/ui/Select";
import { AgentWindow } from "@/components/kanban/AgentWindow";
import { useAgentWindowGeometry } from "@/components/kanban/agentWindowGeometry";
import { CloseGlyph } from "@/components/kanban/kanbanGlyphs";
import { KanbanBoard } from "@/components/kanban/KanbanBoard";
import { KanbanMenu } from "@/components/kanban/kanbanMenus";
import { ReaderPlacement, ReaderPortals, ReaderSlot, type ReaderView } from "@/components/kanban/KanbanReaders";
import { openAgents, type OpenAgent } from "@/components/kanban/openAgents";
import { READER_STORAGE_PREFIX } from "@/components/kanban/readerMemory";
import type { RailSystemRows } from "@/components/legatus/railSystem";
import { ChatBarTitle, EntryBarTitle } from "@/components/mobile/MobileFocusView";
import { MobileProjectSheet } from "@/components/mobile/MobileProjectSheet";
import { MobileSheet, MobileSheetRow } from "@/components/mobile/MobileSheet";
import { MobileBarTitle, MobileShell, type MobileShellHost } from "@/components/mobile/MobileShell";

/* ---------- what is drawn ---------- */

const params = new URLSearchParams(location.search);
const THEME = params.get("theme") === "dark" ? "dark" : "light";
const VARIANT = ([1, 2, 3] as const).find((n) => String(n) === params.get("variant")) ?? 1;
const LAUNCH = params.get("launch");

document.documentElement.dataset.theme = THEME;
document.documentElement.lang = "uk";
localStorage.setItem("llv_lang", "uk");
localStorage.setItem("llv:rail-footer:v1", "folded");
setLocale("uk");
const t = (key: string, vars?: Record<string, string | number>) => translate("uk", key as never, vars as never);

/* A frozen clock: every age reads the same in each render. */
const NOW_MS = Date.parse("2026-12-02T10:41:00.000Z");
const NOW = NOW_MS / 1000;
Date.now = () => NOW_MS;
const iso = (secondsAgo: number) => new Date(NOW_MS - secondsAgo * 1000).toISOString();

/* ---------- the words this prototype adds ---------- */

const WORDS = {
  placeholder: "Напишіть питання або завдання…",
  project: "Проєкт",
  choose: "Оберіть проєкт",
  pickerTitle: "Проєкт агента",
  starting: "запускається",
  refused: "Агент не запустився: жоден акаунт Claude зараз не приймає роботу. Увійдіть в акаунт знову й надішліть ще раз.",
};
/* The form's own two strings the window says differently. The product form
   reads them from the dictionary, so the prototype changes them there. From
   Send on the field invites what the conversation's field invites. With no
   project chosen the control above the field asks for it, so the form's own
   line about the missing folder is empty. */
Object.defineProperty(uk, "draft.placeholderStructured", { get: () => (launch.prompt ? t("composer.placeholderSend") : WORDS.placeholder) });
if (VARIANT === 2) Object.assign(uk as Record<string, unknown>, { "draft.folderUnknown": "" });

/* ---------- invented projects and work ---------- */

const HOME = "home-demo";
const PROJECTS = [
  { key: "orbit-store", root: "/work/orbit-store", age: 40 },
  { key: "clinic-site", root: "/work/clinic-site", age: 1_500 },
  { key: "delivery-bot", root: "/work/delivery-bot", age: 95 },
  { key: "rental-crm", root: "/work/rental-crm", age: 310 },
  { key: "podcast-landing", root: "/work/podcast-landing", age: 93_000 },
  /* The home folder's own project: `projectIdentityFromDirectory` names it `home-<folder>`. */
  { key: HOME, root: "~", age: 260_000 },
];
/* The rule variant 1 stands on. The sidebar's first project is another one, so the frames tell the two apart. */
const LAST_OPENED = "clinic-site";
const rootOf = (project: string) => PROJECTS.find((entry) => entry.key === project)?.root ?? "";
const NAMES = Object.fromEntries(PROJECTS.map(({ key }) => [key, key]));
const CATALOG = PROJECTS.map(({ key, root, age }) => ({ project: key, displayName: key, projectRoot: root, repository: null, smt: NOW - age, conversations: 4 })) as unknown as ProjectCatalogEntry[];

let pid = 5_100;
const conversation = (project: string, id: string, title: string, over: Partial<FileEntry> = {}): FileEntry => ({
  path: `/sessions/${project}/${id}.jsonl`, root: "claude-projects", name: `${id}.jsonl`, project, projectName: project, projectRoot: rootOf(project), cwd: rootOf(project),
  title, engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: NOW - 60, size: 4_096, activity: "idle", proc: null, pid: ++pid,
  model: "claude-opus-5-5", effort: "high", pendingQuestion: null, waitingInput: null, conversationId: `conversation_${id}`, generation: 1, ...over,
} as unknown as FileEntry);
const atWork = (secondsAgo: number, startedAgo: number): Partial<FileEntry> => ({
  activity: "live", proc: "running", mtime: NOW - secondsAgo, lastTurn: { startedAt: NOW_MS - startedAgo * 1000, endedAt: null },
} as Partial<FileEntry>);

const CSV = conversation("orbit-store", "csv", "Експорт CSV падає на великих проєктах", atWork(40, 900));
const TRACK = conversation("delivery-bot", "track", "Бот двічі надсилає трек-номер", { ...atWork(95, 420), engine: "codex", fmt: "codex", root: "codex-sessions", model: "gpt-6-astra" } as Partial<FileEntry>);
const DOCTORS = conversation("clinic-site", "doctors", "Сторінка лікарів: фото і графік", { mtime: NOW - 1_500 });
const SHELL = conversation(HOME, "shell", "Почистити старі архіви", { mtime: NOW - 260_000 });
const CONTRACT = conversation("rental-crm", "contracts", "Шаблон договору оренди", atWork(310, 600));
const BOARD_FILES = [
  CSV, TRACK, CONTRACT,
  DOCTORS,
  conversation("podcast-landing", "player", "Плеєр на лендингу", { mtime: NOW - 93_000 }),
  SHELL,
];
const task = (id: string, project: string, text: string, file: FileEntry, secondsAgo: number, status: BoardTask["status"] = "assigned"): BoardTask => ({
  id, project, text, status, placement: "unplaced", revision: `r-${id}`,
  assignments: [{ path: file.path, conversationId: file.conversationId, panePid: null, state: "delivered", error: null, at: iso(secondsAgo) }],
  createdAt: iso(secondsAgo + 60), updatedAt: iso(secondsAgo),
} as unknown as BoardTask);
const BOARD_TASKS = [
  task("t-csv", "orbit-store", "Експорт CSV падає на великих проєктах\nПонад 50 тис. рядків воркер вилітає по пам’яті.", CSV, 40),
  task("t-track", "delivery-bot", "Бот двічі надсилає трек-номер\nДругий лист іде після повтору вебхука.", TRACK, 95),
  task("t-contract", "rental-crm", "Шаблон договору оренди\nПоля для двох орендарів і застави.", CONTRACT, 310, "inbox"),
  task("t-doctors", "clinic-site", "Сторінка лікарів: фото і графік\nГрафік береться з таблиці реєстратури.", DOCTORS, 1_500, "done"),
  task("t-prices", "clinic-site", "Оновити ціни на аналізи\nНовий прайс із першого числа.", DOCTORS, 5_000, "inbox"),
  task("t-shell", HOME, "Почистити старі архіви\nЛишити тільки цей рік.", SHELL, 260_000, "done"),
];

/* ---------- the launched agent ---------- */

const launch = {
  version: 0, prompt: null as string | null, project: "", listeners: new Set<() => void>(),
  /** 0 nothing, 1 the first words, 2 the first answer. */
  lines: 0,
  change(next: Partial<{ prompt: string | null; project: string; lines: number }>) {
    Object.assign(launch, next);
    launch.version += 1;
    for (const listener of [...launch.listeners]) listener();
  },
  subscribe: (listener: () => void) => { launch.listeners.add(listener); return () => { launch.listeners.delete(listener); }; },
};
const useLaunch = () => { useSyncExternalStore(launch.subscribe, () => launch.version, () => 0); return launch; };
const LAUNCH_ID = "launch-new-agent";
const CONVERSATION_ID = "conversation_new_agent";

const USAGE = { input_tokens: 120, cache_read_input_tokens: 18_000, cache_creation_input_tokens: 0, output_tokens: 160 };
const said = (id: string, secondsAgo: number, text: string, tool?: { id: string; name: string; input: Record<string, unknown> }) => JSON.stringify({
  type: "assistant", uuid: id, timestamp: iso(secondsAgo), requestId: `req-${id}`,
  message: { id: `msg-${id}`, role: "assistant", stop_reason: tool ? "tool_use" : "end_turn", usage: USAGE, content: [...(text ? [{ type: "text", text }] : []), ...(tool ? [{ type: "tool_use", ...tool }] : [])] },
});
const toolResult = (id: string, secondsAgo: number, text: string) => JSON.stringify({ type: "user", uuid: `r-${id}`, timestamp: iso(secondsAgo), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });

/** The same answer in every variant. Without a project the agent starts in the
    home folder and has to find the site first. */
function transcript(): string[] {
  const file = VARIANT === 3 ? "~/work/clinic-site/src/booking/sendMail.ts" : "src/booking/sendMail.ts";
  return [
    JSON.stringify({ type: "user", uuid: "u-1", timestamp: iso(48), message: { role: "user", content: launch.prompt ?? "" } }),
    ...(VARIANT === 3 ? [
      said("a-0", 44, "Я в домашній теці, тож спершу шукаю, де лежить код сайту.", { id: "t-find", name: "Bash", input: { command: "ls ~/work", description: "Знайти теку сайту" } }),
      toolResult("t-find", 43, "clinic-site\ndelivery-bot\norbit-store"),
    ] : []),
    said("a-1", 38, VARIANT === 3 ? "" : "Дивлюся, як форма запису надсилає лист.", { id: "t-read", name: "Read", input: { file_path: file } }),
    toolResult("t-read", 37, "await mailer.send(letter, { timeout: 2000 }).catch(() => null);"),
    ...(launch.lines >= 2 ? [said("a-2", 12, [
      "Лист губиться, бо форма чекає на поштовий сервіс 2 секунди, а він відповідає за 3–4. Запит обривається, помилку ніхто не бачить, і пацієнт лишається без підтвердження.",
      "",
      `Місце в коді: \`${file}\`, рядок 41.`,
      "",
      "Можу підняти очікування до 10 секунд і додати один повтор. Поки перевіряю, чи так само поводиться лист про скасування.",
    ].join("\n"), { id: "t-cancel", name: "Read", input: { file_path: file.replace("sendMail", "cancelMail") } })] : []),
  ];
}

const tails = new Map<string, LogTailState>();
function tailOf(file: FileEntry): LogTailState {
  const own = file.conversationId === CONVERSATION_ID;
  const key = own ? `${file.path}:${launch.lines}` : file.path;
  let state = tails.get(key);
  if (!state) {
    const lines = own ? (file.path.startsWith("spawn:") ? [] : transcript()) : [said(file.name, 60, "Дивлюся.")];
    state = { lines, linesStart: 0, size: lines.length, loading: false, error: null, tickTime: null, paused: false, setPaused() {}, clear() {}, hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0 } as LogTailState;
    tails.set(key, state);
  }
  return state;
}
setRuntimeUiEnabledForTests(false);
setLogFeedDependenciesForTests({ useLogTail: (file) => useSyncExternalStore(launch.subscribe, () => tailOf(file as FileEntry), () => tailOf(file as FileEntry)) });

/* ---------- no server stands behind the prototype ---------- */

const account = (id: string, label: string, plan: string, usedPercent: number) => ({
  id, label, kind: "managed", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, auth: { state: "authenticated", plan },
  limits: { state: "fresh", session: { usedPercent, resetsAt: iso(-7_200), windowMinutes: 300 }, weekly: null },
});
const ACCOUNTS = {
  claude: { active: "default", accounts: [account("default", "Акаунт A", "Max", 42), account("account-c", "Акаунт C", "Max", 18)], mutationLocked: false, migration: null, autoBalance: null },
  codex: { active: "default", accounts: [account("default", "Акаунт B", "Pro", 35)], mutationLocked: false, migration: null, autoBalance: null },
};
const IMAGES = { supported: true, reason: null, formats: ["image/png", "image/jpeg"], maxImages: 8, maxRawBytesPerImage: 5_000_000, maxEncodedBytesPerRequest: 20_000_000 };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const requests: unknown[] = [];
(window as unknown as { __launches: unknown[] }).__launches = requests;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return realFetch(input, init);
  const method = (init?.method ?? "GET").toUpperCase();
  if (url.pathname === "/api/task-icons") return realFetch(input, init);
  if (url.pathname === "/api/accounts") return Response.json(ACCOUNTS);
  if (url.pathname === "/api/orchestrator/seat") return Response.json({ all: { conversationIds: ["conversation_seat"], paths: [], previous: { conversationIds: [], paths: [] } } });
  if (url.pathname === "/api/tmux/targets") {
    const { reqs = [] } = JSON.parse(String(init?.body ?? "{}")) as { reqs?: { id: string }[] };
    return Response.json({ targets: Object.fromEntries(reqs.map((req) => [req.id, `demo:${req.id}.0`])) });
  }
  if (url.pathname === "/api/spawn" && method === "GET") return Response.json({ dirs: [], cwd: null, spawnTransport: "structured", imageInput: { claude: IMAGES, codex: IMAGES } });
  if (url.pathname === "/api/spawn") {
    const body = JSON.parse(String(init?.body)) as { prompt: string; cwd: string };
    requests.push(body);
    launch.change({ prompt: body.prompt });
    if (LAUNCH === "hold") return new Promise<Response>(() => {});
    await wait(900);
    if (LAUNCH === "refused") {
      launch.change({ prompt: null });
      return Response.json({ error: WORDS.refused }, { status: 422 });
    }
    return Response.json({ ok: true, launched: true, transport: "structured", state: "path-pending", target: "", launchId: LAUNCH_ID, conversationId: CONVERSATION_ID, initialMessage: "queued" });
  }
  return Response.json({});
}) as typeof fetch;
class SilentEventSource { onerror = null; onmessage = null; onopen = null; readyState = 2; close() {} addEventListener() {} removeEventListener() {} }
(globalThis as unknown as { EventSource: unknown }).EventSource = SilentEventSource;

/* ---------- the project line, the one thing the variants differ in ---------- */

function ProjectLine({ project, onPick, phone }: { project: string; onPick: (project: string) => void; phone: boolean }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const pick = (next: string) => { setAnchor(null); onPick(next); };
  const close = useCallback((refocus: boolean) => setAnchor((current) => { if (refocus) current?.querySelector("button")?.focus(); return null; }), []);
  const host = document.querySelector<HTMLElement>("[data-new-agent-window]") ?? document.body;
  const lineRef = useRef<HTMLDivElement>(null);
  const face = (
    <>
      <span className="min-w-0 truncate">{project || WORDS.choose}</span>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
    </>
  );
  const weight = project ? "font-semibold" : "";
  return (
    /* As wide as what it holds and never narrower than the menu, which opens right-aligned to it and so stays over the form. */
    <div ref={lineRef} data-new-agent-project={project || "none"} className="flex w-fit min-w-[200px] max-w-full items-center gap-2 text-ui">
      {/* With nothing chosen the control asks by itself, and the label would say the project twice. */}
      {project ? <span className="shrink-0 text-secondary">{WORDS.project}</span> : null}
      <button
        type="button"
        data-new-agent-project-open=""
        aria-haspopup={phone ? "dialog" : "menu"}
        aria-expanded={Boolean(anchor)}
        aria-label={project ? `${WORDS.pickerTitle}: ${project}` : WORDS.choose}
        onClick={() => setAnchor(anchor ? null : lineRef.current)}
        className={phone
          ? "group inline-flex h-11 min-w-11 items-center rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          : `${SELECT_RECIPE} inline-flex items-center gap-1 ${weight} hover:border-accent/45`}
      >
        {/* A 44 px target around the 32 px face, as the composer's own recovery button has it on the phone. */}
        {phone ? <span className={`${SELECT_RECIPE_ROOMY} inline-flex items-center gap-1 ${weight}`}>{face}</span> : face}
      </button>
      {anchor && !phone ? createPortal(
        <KanbanMenu
          anchor={anchor}
          label={WORDS.pickerTitle}
          onClose={close}
          items={PROJECTS.map(({ key }) => ({ type: "radio" as const, label: key, checked: key === project, keepFocus: true, onSelect: () => pick(key) }))}
        />, host) : null}
      {anchor && phone ? createPortal(
        <MobileSheet name="switch" title={WORDS.pickerTitle} onClose={() => close(true)}>
          {PROJECTS.map(({ key }) => (
            <MobileSheetRow key={key} label={key} checked={key === project} trailing={key === project ? <Check className="h-[18px] w-[18px] text-accent" aria-hidden /> : null} onSelect={() => pick(key)} />
          ))}
        </MobileSheet>, host) : null}
    </div>
  );
}

/** A node at the top of the launch form. The product form has no slot there, so the prototype makes one. */
function useFormLead(): HTMLElement {
  const [host] = useState(() => document.createElement("div"));
  useEffect(() => {
    document.querySelector("[data-new-agent-window] [data-draft-form]")?.prepend(host);
    return () => host.remove();
  }, [host]);
  return host;
}

/** Keeps controls of the launch form switched off while `off` holds, whatever
    the form itself says. The product form has no property for it, so the
    prototype writes the attribute and gives it back to the form afterwards. */
function useSwitchedOff(selector: string, off: boolean) {
  useEffect(() => {
    const form = document.querySelector("[data-new-agent-window] [data-draft-form]");
    if (!off || !form) return;
    const controls = () => [...form.querySelectorAll<HTMLButtonElement>(selector)];
    const apply = () => { for (const control of controls()) if (!control.disabled) control.disabled = true; };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(form, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled"] });
    return () => {
      observer.disconnect();
      for (const control of controls()) control.disabled = control.getAttribute("aria-disabled") === "true";
    };
  }, [selector, off]);
}

/* ---------- the window ---------- */

const DRAFT_ID = "new-agent-draft";

/** The launch form a board draft uses today, with the project line in it. */
function QuestionForm({ project, setProject, files, sent, phone, onLeave, onSpawned }: {
  project: string; setProject: (project: string) => void; files: FileEntry[]; sent: boolean; phone: boolean; onLeave: () => void; onSpawned: (file: FileEntry) => void;
}) {
  const lead = useFormLead();
  /* No project, no launch. Typing and dictation work all the same. */
  useSwitchedOff("[data-composer-send]", !sent && !project);
  /* The question is sent: nothing in the form works until the conversation takes over. */
  useSwitchedOff(".composer-ghost", sent);
  /* A refused launch gives the field back with its text; the cursor returns with it. */
  const wasSent = useRef(false);
  useEffect(() => {
    if (sent) { wasSent.current = true; return; }
    if (!wasSent.current) return;
    wasSent.current = false;
    const timer = setTimeout(() => document.querySelector<HTMLTextAreaElement>("[data-new-agent-window] textarea")?.focus(), 60);
    return () => clearTimeout(timer);
  }, [sent]);
  const pick = (next: string) => {
    if (!resolveSystemDraftCwd(DRAFT_ID, rootOf(next))) setDraftCwd(DRAFT_ID, rootOf(next));
    setProject(next);
    /* After the list has closed: the phone's sheet gives the focus back to the control that opened it. */
    setTimeout(() => document.querySelector<HTMLTextAreaElement>("[data-new-agent-window] textarea")?.focus(), 60);
  };
  return (
    <>
      <DraftAgentPane draftId={DRAFT_ID} project={project} files={files} onClose={onLeave} onSpawned={onSpawned} />
      {!sent && VARIANT !== 3 ? createPortal(<ProjectLine project={project} onPick={pick} phone={phone} />, lead) : null}
    </>
  );
}

interface WindowProps {
  agent: FileEntry | null;
  project: string;
  setProject: (project: string) => void;
  files: FileEntry[];
  onSpawned: (file: FileEntry) => void;
  onLeave: () => void;
  onCloseAgent: () => void;
}

const firstLine = (text: string) => text.split("\n")[0]!.trim();

/** Desktop: the agent window, mounted over the page the way a relay's chats mount it (`RelayChats.tsx`). */
function DesktopWindow({ agent, project, setProject, files, onSpawned, onLeave, onCloseAgent }: WindowProps) {
  const { t: tr } = useLocale();
  const { prompt } = useLaunch();
  const placement = useMemo(() => new ReaderPlacement(), []);
  const key = agent ? conversationIdentity(agent) : DRAFT_ID;
  /* The reader is handed the project where a board hands it the card, so the
     list's second line says where the agent runs. */
  const views: ReaderView[] = agent ? [{ readerKey: key, file: agent, owner: { cardId: "new-agent", cardTitle: agent.project, stage: null }, composerPrimary: true }] : [];
  const title = prompt ? firstLine(prompt) : t("legatus.rail.newAgent");
  /* Until Send there is no agent, so there is no list of agents beside the form (prototype.css) and the window is named by its title. */
  const unsent = !agent && !prompt;
  const agents: OpenAgent[] = agent
    ? openAgents(tr, views, [{ key }], NOW)
    : unsent ? [] : [{ key, name: title, card: project || null, role: "neutral", tone: "accent", live: true, state: "waiting", stateWord: WORDS.starting }];
  useLayoutEffect(() => {
    const frame = document.querySelector("[data-new-agent-window] [data-agent-window-frame]");
    frame?.setAttribute("aria-label", unsent ? title : tr("kanban.openAgents.aria", { count: 1 }));
  }, [unsent, title, tr]);
  /* The cursor stays in the field: the conversation's composer takes it over from the form's. */
  const agentPath = agent?.path;
  useEffect(() => {
    if (!agentPath) return;
    const timer = setTimeout(() => {
      if (document.activeElement === document.body) document.querySelector<HTMLTextAreaElement>("[data-new-agent-window] textarea:not(:disabled)")?.focus();
    }, 120);
    return () => clearTimeout(timer);
  }, [agentPath]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector(".kb .menu")) onLeave();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onLeave]);
  return (
    <div className="contents" data-new-agent-unsent={unsent ? "" : undefined}>
      <AgentWindow agents={agents} current={key} pending={false} onJump={() => {}} onStep={() => {}} onClose={onCloseAgent} onCloseAll={onCloseAgent} onLeave={onLeave}>
        {agent ? <ReaderSlot key={key} placement={placement} readerKey={key} /> : (
          <div className="reader-slot" data-reader-slot={key}>
            <div className="reader conv na-draft flex min-w-0 flex-1 flex-col" tabIndex={-1} role="region" aria-label={title} data-role-host="reader" data-role="neutral">
              <div className="conv-head">
                <div className="ch-row">
                  <RoleFrameMark role="neutral" />
                  <RoleAvatar role="neutral" size={26} />
                  {prompt ? <span className="ch-dot tone-accent live" aria-hidden="true" /> : null}
                  <span className="ch-title" title={title}>{title}</span>
                  <span className="spacer" />
                  <button type="button" className="icon-btn sm" data-reader-close={key} aria-label={t("common.close")} title={t("common.close")} onClick={onLeave}><CloseGlyph /></button>
                </div>
                {prompt ? <div className="ch-meta"><span className="ch-state tone-accent" data-new-agent-state="">{WORDS.starting}</span></div> : null}
              </div>
              {prompt ? null : <div className="min-h-0 flex-1" />}
              <QuestionForm project={project} setProject={setProject} files={files} sent={Boolean(prompt)} phone={false} onLeave={onLeave} onSpawned={onSpawned} />
            </div>
          </div>
        )}
      </AgentWindow>
      <ReaderPortals placement={placement} readers={views} now={NOW} onClose={onCloseAgent} onLeave={onLeave} onMenu={() => {}} />
    </div>
  );
}

/** Phone: the conversation screen, the phone's form of the same window. */
function PhoneWindow({ agent, project, setProject, files, onSpawned, onLeave }: WindowProps) {
  const { prompt } = useLaunch();
  const entry = { key: DRAFT_ID, file: null, label: firstLine(prompt ?? ""), meta: WORDS.starting, section: "drafts" as const };
  /* The padding `MobileFocusView` keeps under its column, for a browser whose keyboard covers the page. */
  const keyboard = useKeyboardInset();
  return (
    <div
      data-new-agent-window=""
      data-new-agent-starting={prompt && !agent ? "" : undefined}
      style={keyboard > 0 ? { paddingBottom: keyboard } : undefined}
      className="relative flex h-dvh min-h-0 min-w-0 max-w-[100dvw] flex-col overflow-hidden bg-canvas text-primary"
      /* ‹ leaves the screen; the prototype keeps no navigation stack under it. */
      onClickCapture={(event) => { if ((event.target as HTMLElement).closest("[data-mobile2-back]")) { event.stopPropagation(); onLeave(); } }}
    >
      <MobileShell
        screen="chat"
        screenId={agent ? conversationIdentity(agent) : DRAFT_ID}
        title={agent
          ? <ChatBarTitle file={agent} offline={false} stage={null} bump={null} />
          : prompt ? <EntryBarTitle entry={entry as never} offline={false} bump={null} /> : <MobileBarTitle>{t("mobile2.chat.draft")}</MobileBarTitle>}
        back
        menu={Boolean(agent)}
        renderSheet={() => null}
      >
        {agent
          ? <ConversationRoleScope value="neutral"><BranchPane file={agent} tasks={[]} isRoot chromeInMenu onClose={() => {}} /></ConversationRoleScope>
          : <QuestionForm project={project} setProject={setProject} files={files} sent={Boolean(prompt)} phone onLeave={onLeave} onSpawned={onSpawned} />}
      </MobileShell>
    </div>
  );
}

/* ---------- the page ---------- */

/** The board of one project, as the product draws it, without its orchestrator. */
function ProjectBoard({ project, files, tasks }: { project: string; files: FileEntry[]; tasks: BoardTask[] }) {
  const groups = useMemo(() => createOverviewGroups(), []);
  const own = useMemo(() => files.filter((file) => file.project === project), [files, project]);
  const ownTasks = tasks.filter((entry) => entry.project === project);
  return (
    <KanbanBoard
      project={project} groups={groups(own, [project], NOW)} manual={[]} files={own} flows={[]} pipelines={[]} tasks={ownTasks} allTasks={ownTasks} drafts={[]}
      now={NOW} loaded catalogFailures={0} selection={NO_SET} seatRefs={null} onNewAgent={() => {}}
      barLead={() => <h1 className="text-[13.5px] font-bold">{project}</h1>}
    />
  );
}

const NO_SET: ReadonlySet<string> = new Set();
const NO_NEEDS: ReadonlyMap<string, number> = new Map();

function App() {
  const phone = useIsMobile();
  const [open, setOpen] = useState(false);
  const [project, setProject] = useState("");
  const [agent, setAgent] = useState<FileEntry | null>(null);
  const [closes, setCloses] = useState(0);
  const [view, setView] = useState(OVERVIEW);
  const regionRef = useRef<HTMLDivElement>(null);
  useAgentWindowGeometry(regionRef);

  const press = () => {
    const at = VARIANT === 1 ? LAST_OPENED : VARIANT === 3 ? HOME : "";
    clearDraftStorage(DRAFT_ID);
    if (at) setDraftCwd(DRAFT_ID, rootOf(at));
    launch.change({ prompt: null, lines: 0 });
    setProject(at);
    setAgent(null);
    setOpen(true);
  };
  /* The launch answered: its own provisional conversation takes the window,
     then the transcript's, then the first answer. */
  const spawned = useCallback((file: FileEntry) => {
    const title = firstLine(launch.prompt ?? "");
    setAgent({ ...file, title });
    void (async () => {
      await wait(1_200);
      launch.change({ lines: 1 });
      setAgent(conversation(file.project, "new_agent", title, { ...atWork(37, 48), path: `/sessions/${file.project}/new_agent.jsonl`, conversationId: CONVERSATION_ID }));
      await wait(1_500);
      launch.change({ lines: 2 });
      setAgent((current) => current && { ...current, mtime: NOW - 12 });
    })();
  }, []);
  const leave = useCallback(() => {
    setOpen(false);
    /* The project board's own memory of open agents: closing the window leaves
       the agent open, so that board's header («1 агент») brings it back. */
    if (agent) localStorage.setItem(READER_STORAGE_PREFIX + agent.project, JSON.stringify([{ key: conversationIdentity(agent), path: agent.path, folded: false }]));
    setCloses((count) => count + 1);
    /* The keyboard goes back to the row that opened the window. */
    setTimeout(() => document.querySelector<HTMLElement>("[data-rail-new-agent]")?.focus(), 60);
  }, [agent]);
  const closeAgent = useCallback(() => { setOpen(false); setAgent(null); setCloses((count) => count + 1); }, []);

  const files = useMemo(() => (agent && !agent.path.startsWith("spawn:") ? [agent, ...BOARD_FILES] : BOARD_FILES), [agent]);
  /* The launch's own task, as `launchMembershipInput` mints it: in the agent's project, named by the question. */
  const tasks = useMemo(() => (agent && !agent.path.startsWith("spawn:") ? [task("t-new", agent.project, agent.title, agent, 12), ...BOARD_TASKS] : BOARD_TASKS), [agent]);

  /* Finished work stands on its project's board; the Overview shows what is open. */
  const openTasks = useMemo(() => tasks.filter((entry) => entry.status !== "done"), [tasks]);

  const system: RailSystemRows = { legatusSelected: false, needs: 0, working: 1, tickTone: "ok", onOpenLegatus: () => {}, onNewAgent: press };
  const shared = { files, projectCatalog: CATALOG, projectDisplayNames: NAMES, pipelines: [], workflows: [], archivedProjects: NO_SET, now: NOW, needsYouCounts: NO_NEEDS, loaded: true };
  const host: MobileShellHost = {
    attentionCount: 0, arrival: null,
    renderSheet: (name, close) => (name === "projects"
      ? <MobileProjectSheet {...shared} selected={OVERVIEW} crownedProjects={NO_SET} catalogFailures={0} onSelect={close} onClose={close} system={system} /> : null),
  };
  const overview: ReactNode = (
    <OverviewBoard key={closes} {...shared} tasks={openTasks} onSelectProject={setView} onOpenSearch={() => {}} mobileShell={phone ? host : null} />
  );
  const windowProps: WindowProps = { agent, project, setProject, files: BOARD_FILES, onSpawned: spawned, onLeave: leave, onCloseAgent: closeAgent };
  if (phone) return open ? <PhoneWindow {...windowProps} /> : <div className="flex h-dvh flex-col">{overview}</div>;
  return (
    <div className="flex h-full bg-canvas text-primary">
      <ProjectRail {...shared} selected={view} crownedProjects={NO_SET} onSelect={setView} onCreateProject={undefined} onHide={() => {}} system={system} />
      <main className="flex min-w-0 flex-1 flex-col">
        <div ref={regionRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {view === OVERVIEW ? overview : <ProjectBoard key={view} project={view} files={files} tasks={tasks} />}
          {open ? <div className="kb" data-new-agent-window=""><DesktopWindow {...windowProps} /></div> : null}
        </div>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
