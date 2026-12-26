/*
 * Everything the prototype shows and nothing it draws: invented projects,
 * tasks, rules and one conversation, a frozen clock, and the stubs that stand
 * where the server would. No request leaves the page.
 */
import { setRuntimeUiEnabledForTests } from "@/hooks/runtimeBus";
import type { LogTailState } from "@/hooks/useLogTail";
import type { RuntimeSessionView } from "@/hooks/useRuntime";
import { capabilitiesFor } from "@/components/agentCapabilities";
import { setConversationComposerRuntimeDependenciesForTests } from "@/components/conversationComposerRuntime";
import { setLogFeedDependenciesForTests } from "@/components/logFeedDependencies";
import { setLocale, translate } from "@/lib/i18n";
import type { FrameRole } from "@/lib/roleFrames";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry, ProjectCatalogEntry } from "@/lib/types";

/* ---------- what the address asks for ---------- */

const params = new URLSearchParams(location.search);
const one = <T extends string>(name: string, values: readonly T[]): T => values.find((value) => value === params.get(name)) ?? values[0]!;
export const LOOK = one("look", ["1", "2", "3"]);
/** `bare`: a clean start in the home folder with no role. `usual`: the usual mode with a project picked. */
export const STATE = one("state", ["opened", "clean", "role", "contents", "started", "bare", "usual"]);
export const ENGINE = one("engine", ["claude", "codex"]);
const THEME = one("theme", ["light", "dark"]);

document.documentElement.dataset.theme = THEME;
document.documentElement.lang = "uk";
localStorage.setItem("llv_lang", "uk");
localStorage.setItem("llv:rail-footer:v1", "folded");
setLocale("uk");
export const t = (key: string, vars?: Record<string, string | number>) => translate("uk", key as never, vars as never);

/* A frozen clock: every age reads the same in each render. */
const NOW_MS = Date.parse("2026-12-26T10:41:00.000Z");
export const NOW = NOW_MS / 1000;
Date.now = () => NOW_MS;
const iso = (secondsAgo: number) => new Date(NOW_MS - secondsAgo * 1000).toISOString();

/* ---------- the words this prototype adds ---------- */

export const WORDS = {
  usual: "Звичайний",
  clean: "Чистий",
  gets: "Отримає",
  got: "Отримав",
  agentGets: "Агент отримає",
  agentGot: "Агент отримав",
  role: "Роль",
  addRole: "Додати роль",
  noRole: "Без ролі",
  tools: "Інструменти Delegatus",
  memory: "Пам’ять і\u00a0правила",
  roleMemory: "Пам’ять ролі",
  repo: "Інструкції репозиторію",
  /** Everything the switch brings: Claude has no way to take the file alone (FEASIBILITY.md). */
  repoLoad: { claude: "CLAUDE.md, навички, хуки", codex: "AGENTS.md" },
  addRule: "Додати правило",
  yourRule: "Ваше правило",
  ruleField: "Ваше правило для цього агента",
  remove: "Прибрати",
  rules: "Правила",
  more: (count: number) => `Ще ${count}`,
  /** Before the start a selector may still leave some out, so the count is a ceiling. */
  upTo: (count: number) => `до ${count} ${count % 10 === 1 && count % 100 !== 11 ? "правила" : "правил"}`,
};

/* ---------- the start ---------- */

export type Mode = "usual" | "clean";
export interface Start {
  mode: Mode;
  engine: "claude" | "codex";
  model: string;
  /** Empty: the home folder. */
  project: string;
  text: string;
  /** Goes in only with a clean start. */
  role: FrameRole | null;
  /** The repository's own instruction file goes in with a clean start. */
  repo: boolean;
  rules: string[];
  /** Look 1's list of what goes in is opened. */
  open: boolean;
  /** The role's rules are unfolded. */
  read: boolean;
  started: boolean;
}
export type Change = (next: Partial<Start>) => void;

const QUESTION = "Як скоротити запис до лікаря? Подивися свіжим оком.";
export const TITLE = "Скоротити запис";
const OWN_RULE = "Показуй два варіанти, перш ніж радити.";
export const FIRST: Start = {
  mode: STATE === "opened" || STATE === "usual" ? "usual" : "clean",
  engine: ENGINE,
  model: ENGINE === "claude" ? "claude-opus-5-6" : "gpt-6.2-sol",
  project: STATE === "opened" || STATE === "bare" ? "" : "clinic-site",
  text: STATE === "opened" ? "" : QUESTION,
  role: STATE === "role" || STATE === "contents" || STATE === "started" ? "architect" : null,
  repo: params.has("repo"),
  rules: STATE === "contents" || STATE === "started" ? [OWN_RULE] : [],
  open: STATE === "contents",
  read: STATE === "contents",
  started: STATE === "started",
};

export interface RoleRules {
  /** How many the role has: the most that can go in. */
  count: number;
  /** How many the selector sent at the start. */
  sent: number;
  /** The three read first. */
  first: string[];
}
/** Invented rules. */
const ROLE_RULES: Partial<Record<FrameRole, RoleRules>> = {
  architect: { count: 14, sent: 12, first: ["Спершу знайди в коді, де це вже вирішено.", "Показуй варіанти разом із ціною кожного.", "Перевіряй здогад на запущеній системі."] },
};
const OTHER_COUNTS: Partial<Record<FrameRole, number>> = { builder: 22, "visual-critic": 9, cleaner: 6, "prod-auditor": 5, deployer: 11, merger: 8 };
export const rulesOf = (role: FrameRole): RoleRules => {
  const count = OTHER_COUNTS[role] ?? 3;
  return ROLE_RULES[role] ?? { count, sent: count, first: ["Перевір результат, перш ніж казати «готово».", "Чуже не чіпай без дозволу."] };
};

/* ---------- invented projects and work ---------- */

const PROJECTS = [
  { key: "orbit-store", root: "/work/orbit-store", age: 40 },
  { key: "delivery-bot", root: "/work/delivery-bot", age: 95 },
  { key: "rental-crm", root: "/work/rental-crm", age: 310 },
  { key: "clinic-site", root: "/work/clinic-site", age: 1_500 },
  { key: "podcast-landing", root: "/work/podcast-landing", age: 93_000 },
];
export const PROJECT_KEYS = PROJECTS.map(({ key }) => key);
const rootOf = (project: string) => PROJECTS.find((entry) => entry.key === project)?.root ?? "/work";
export const NAMES = Object.fromEntries(PROJECTS.map(({ key }) => [key, key]));
export const CATALOG = PROJECTS.map(({ key, root, age }) => ({ project: key, displayName: key, projectRoot: root, repository: null, smt: NOW - age, conversations: 4 })) as unknown as ProjectCatalogEntry[];

let pid = 5_100;
const conversation = (project: string, id: string, title: string, over: Partial<FileEntry> = {}): FileEntry => ({
  path: `/sessions/${project}/${id}.jsonl`, root: "claude-projects", name: `${id}.jsonl`, project, projectName: project, projectRoot: rootOf(project), cwd: rootOf(project),
  title, engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: NOW - 60, size: 4_096, activity: "idle", proc: null, pid: ++pid,
  model: "claude-opus-5-6", effort: "high", pendingQuestion: null, waitingInput: null, conversationId: `conversation_${id}`, generation: 1, ...over,
} as unknown as FileEntry);
const atWork = (secondsAgo: number, startedAgo: number): Partial<FileEntry> => ({
  activity: "live", proc: "running", mtime: NOW - secondsAgo, lastTurn: { startedAt: NOW_MS - startedAgo * 1000, endedAt: null },
} as Partial<FileEntry>);

const CSV = conversation("orbit-store", "csv", "Експорт CSV падає на великих проєктах", atWork(40, 900));
const TRACK = conversation("delivery-bot", "track", "Бот двічі надсилає трек-номер", atWork(95, 420));
const CONTRACT = conversation("rental-crm", "contracts", "Шаблон договору оренди", atWork(310, 600));
const DOCTORS = conversation("clinic-site", "doctors", "Сторінка лікарів: фото і графік", { mtime: NOW - 1_500 });
export const FILES = [CSV, TRACK, CONTRACT, DOCTORS];
const task = (id: string, project: string, text: string, file: FileEntry, secondsAgo: number, status: BoardTask["status"] = "assigned"): BoardTask => ({
  id, project, text, status, placement: "unplaced", revision: `r-${id}`,
  assignments: [{ path: file.path, conversationId: file.conversationId, panePid: null, state: "delivered", error: null, at: iso(secondsAgo) }],
  createdAt: iso(secondsAgo + 60), updatedAt: iso(secondsAgo),
} as unknown as BoardTask);
export const TASKS = [
  task("t-csv", "orbit-store", "Експорт CSV падає на великих проєктах\nПонад 50 тис. рядків воркер вилітає по пам’яті.", CSV, 40),
  task("t-track", "delivery-bot", "Бот двічі надсилає трек-номер\nДругий лист іде після повтору вебхука.", TRACK, 95),
  task("t-contract", "rental-crm", "Шаблон договору оренди\nПоля для двох орендарів і застави.", CONTRACT, 310, "inbox"),
  task("t-prices", "clinic-site", "Оновити ціни на аналізи\nНовий прайс із першого числа.", DOCTORS, 5_000, "inbox"),
];

/* ---------- the started conversation ---------- */

export const started = (start: Start): FileEntry => conversation(start.project || "clinic-site", "new_agent", TITLE, {
  ...atWork(9, 74), engine: start.engine, model: start.model, effort: "high",
} as Partial<FileEntry>);

const USAGE = { input_tokens: 120, cache_read_input_tokens: 18_000, cache_creation_input_tokens: 0, output_tokens: 160 };
const said = (id: string, secondsAgo: number, text: string, tool?: { id: string; name: string; input: Record<string, unknown> }) => JSON.stringify({
  type: "assistant", uuid: id, timestamp: iso(secondsAgo), requestId: `req-${id}`,
  message: { id: `msg-${id}`, role: "assistant", stop_reason: tool ? "tool_use" : "end_turn", usage: USAGE, content: [...(text ? [{ type: "text", text }] : []), ...(tool ? [{ type: "tool_use", ...tool }] : [])] },
});
const toolResult = (id: string, secondsAgo: number, text: string) => JSON.stringify({ type: "user", uuid: `r-${id}`, timestamp: iso(secondsAgo), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });
const TRANSCRIPT = [
  JSON.stringify({ type: "user", uuid: "u-1", timestamp: iso(74), message: { role: "user", content: QUESTION } }),
  said("a-1", 66, "", { id: "t-read", name: "Read", input: { file_path: "src/booking/BookingForm.tsx" } }),
  toolResult("t-read", 65, "export function BookingForm() { return <Steps of={5} />; }"),
  said("a-2", 24, [
    "Зараз запис займає п’ять екранів, а лікарю потрібні лише час і телефон.",
    "",
    "1. **Два екрани.** Лікар і час на першому, телефон на другому. Решту реєстратура питає сама.",
    "2. **Один екран.** Найближчий вільний час уже вибрано, людина лишає телефон.",
    "",
    "Другий швидший, але потребує живого графіка лікарів. Дивлюся, чи він є.",
  ].join("\n"), { id: "t-grep", name: "Read", input: { file_path: "src/schedule/slots.ts" } }),
];
const tail = (lines: string[]): LogTailState => ({
  lines, linesStart: 0, size: lines.length, loading: false, error: null, tickTime: null, paused: false, setPaused() {}, clear() {}, hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
} as LogTailState);
const STARTED = tail(TRANSCRIPT);
const OTHERS = tail([said("other", 60, "Дивлюся.")]);
setRuntimeUiEnabledForTests(false);
setLogFeedDependenciesForTests({ useLogTail: (file) => ((file as FileEntry).name === "new_agent.jsonl" ? STARTED : OTHERS) });

/* The started agent has a live host, so its composer sends to it. */
const live = (file: FileEntry) => ({
  session: {
    conversationId: file.conversationId, sessionKey: { engine: file.engine, sessionId: "new-agent" }, hostKind: file.engine === "claude" ? "claude-broker" : "codex-app-server",
    host: "hosted", turn: "running", provenance: "structured", revision: 1, attentionIds: [], recentReceipts: [], accountId: null, parentConversationId: null, flowId: null, workflowId: null,
    cwd: file.cwd, artifactPath: file.path, activeTurnId: "turn-1",
    capabilities: { steer: true, structuredAttention: false, imageInput: { supported: true }, runtimeSettings: { perTurnEffort: true, perTurnModel: false } },
  },
  uiState: {}, attentions: [], receipts: [], legacy: false, structuredControlsEnabled: true,
}) as unknown as RuntimeSessionView;
const VIEWS = new Map<string, RuntimeSessionView>();
setConversationComposerRuntimeDependenciesForTests({
  useAgentCapabilities: (file) => {
    const view = VIEWS.get(file.path) ?? live(file);
    VIEWS.set(file.path, view);
    return { caps: capabilitiesFor(file, view, { runtimeEnabled: true }), runtime: view, structuredSession: view, runtimeEnabled: true };
  },
});

/* ---------- no server stands behind the prototype ---------- */

const account = (id: string, label: string, plan: string, usedPercent: number) => ({
  id, label, kind: "managed", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, auth: { state: "authenticated", plan },
  limits: { state: "fresh", session: { usedPercent, resetsAt: iso(-7_200), windowMinutes: 300 }, weekly: null },
});
const ACCOUNTS = {
  claude: { active: "default", accounts: [account("default", "Акаунт A", "Max", 42)], mutationLocked: false, migration: null, autoBalance: null },
  codex: { active: "default", accounts: [account("default", "Акаунт B", "Pro", 35)], mutationLocked: false, migration: null, autoBalance: null },
};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith("/api/") || url.pathname === "/api/task-icons") return realFetch(input, init);
  if (url.pathname === "/api/accounts") return Response.json(ACCOUNTS);
  if (url.pathname === "/api/tmux/targets") {
    const { reqs = [] } = JSON.parse(String(init?.body ?? "{}")) as { reqs?: { id: string }[] };
    return Response.json({ targets: Object.fromEntries(reqs.map((req) => [req.id, `demo:${req.id}.0`])) });
  }
  return Response.json({});
}) as typeof fetch;
class SilentEventSource { onerror = null; onmessage = null; onopen = null; readyState = 2; close() {} addEventListener() {} removeEventListener() {} }
(globalThis as unknown as { EventSource: unknown }).EventSource = SilentEventSource;
