import { laneRouteKey } from "@/lib/attention/routeTypes";
import type { Pipeline } from "@/lib/pipelines/types";
import type { PrototypeReviewNotice } from "@/lib/prototypeReview/types";
import { SNIPPET_MATCH_CLOSE, SNIPPET_MATCH_OPEN } from "@/lib/search/snippet";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

/*
 * The invented fleet of the approved navigation prototype, as the routes of the
 * product answer it: 16 projects, 14 agents at work, two open forms and two
 * stops (docs/design/navigation-rewrite/README.md). `issue1695Evidence.fixture.tsx`
 * puts it behind `?rail=fleet`, so a frame of the built Overview and a frame of
 * the prototype show the same work.
 *
 *   &fleet=empty-column  no form waits
 *   &fleet=idle          nobody works, two tasks stand
 *   &fleet=crowd         more than a screen holds: a task with four agents, a
 *                        working orchestrator, long names, nine forms, stops of
 *                        every holder, a lane between two agents
 *   &fleet=forty         40 projects
 */

type Say = Record<"uk" | "en", string>;
interface Project { key: string; name: Say; pinned?: boolean; /** Minutes since anything happened in it. */ recent: number; conversations: number }
interface Work {
  id: string; project: string; title: Say; state: "live" | "form" | "stopped"; role: string;
  engine: "claude" | "codex"; model: string;
  /** Minutes: how long it has worked, waited or stood still. */
  age: number;
  worktree?: string;
}

const same = (text: string): Say => ({ uk: text, en: text });

const PROJECTS: readonly Project[] = [
  { key: "parts", name: { uk: "Каталог запчастин для сільгосптехніки", en: "Spare-parts catalogue for farm machinery" }, pinned: true, recent: 1, conversations: 30 },
  { key: "harbor", name: same("Harbor API"), pinned: true, recent: 2, conversations: 14 },
  { key: "kestrel", name: same("Kestrel CLI"), recent: 3, conversations: 9 },
  { key: "quarry", name: same("Quarry Engine"), recent: 6, conversations: 17 },
  { key: "bramble", name: same("Bramble Sync"), recent: 7, conversations: 6 },
  { key: "saffron", name: same("Saffron Docs"), recent: 11, conversations: 5 },
  { key: "trellis", name: same("trellis-mobile-ios-and-android-client"), recent: 12, conversations: 11 },
  { key: "loom", name: same("Loom Web"), recent: 190, conversations: 8 },
  { key: "cobalt", name: same("Cobalt Billing"), recent: 340, conversations: 12 },
  { key: "clubs", name: { uk: "Розклад гуртків і секцій", en: "Clubs and sports timetable" }, recent: 900, conversations: 4 },
  { key: "vesper", name: same("Vesper Auth"), recent: 1_500, conversations: 7 },
  { key: "thistle", name: same("Thistle Mailer"), recent: 2_900, conversations: 3 },
  { key: "flint", name: same("Flint Metrics"), recent: 4_400, conversations: 5 },
  { key: "orchard", name: same("Orchard Studio"), recent: 8_800, conversations: 2 },
  { key: "pebble", name: same("Pebble Notes"), recent: 17_000, conversations: 1 },
  { key: "cinder", name: same("Cinder Search"), recent: 51_000, conversations: 6 },
];

const OPUS = { engine: "claude" as const, model: "claude-opus-5-6" };
const SONNET = { engine: "claude" as const, model: "claude-sonnet-5-6" };
const ASTRA = { engine: "codex" as const, model: "gpt-6-astra" };

/** Newest first: every surface keeps this order. */
const WORK: readonly Work[] = [
  { id: "prices", project: "parts", state: "live", role: "builder", ...OPUS, age: 1, title: { uk: "Імпорт прайсів у трьох форматах постачальників", en: "Import price lists in three supplier formats" } },
  { id: "webhook", project: "harbor", state: "live", role: "reviewer", ...ASTRA, age: 2, title: { uk: "Повтор вебхуків після збою", en: "Webhook retries after an outage" } },
  { id: "init", project: "kestrel", state: "live", role: "builder", ...ASTRA, age: 3, worktree: "init-empty-repo", title: { uk: "Команда init для порожнього репозиторію", en: "The init command for an empty repository" } },
  { id: "photos", project: "parts", state: "live", role: "reviewer", ...SONNET, age: 4, worktree: "photo-thumbnails", title: { uk: "Фото запчастин: стиснення і мініатюри", en: "Part photos: compression and thumbnails" } },
  { id: "planner", project: "quarry", state: "live", role: "builder", ...OPUS, age: 6, worktree: "planner-cache", title: { uk: "Кеш планувальника запитів", en: "Query planner cache" } },
  { id: "resume", project: "bramble", state: "live", role: "merger", ...OPUS, age: 7, title: { uk: "Відновлення синхронізації після обриву мережі", en: "Resume the sync after a dropped connection" } },
  { id: "limits", project: "harbor", state: "live", role: "builder", ...OPUS, age: 8, title: { uk: "Обмеження частоти запитів для партнерів", en: "Request rate limits for partners" } },
  { id: "notes", project: "saffron", state: "live", role: "neutral", ...SONNET, age: 11, title: { uk: "Чернетка приміток до версії\u00a04.2", en: "Draft of the 4.2 release notes" } },
  { id: "offline", project: "trellis", state: "live", role: "builder", ...ASTRA, age: 12, title: { uk: "Офлайн-режим: черга змін і конфлікти після повернення мережі", en: "Offline mode: the change queue and conflicts once the network is back" } },
  { id: "typos", project: "parts", state: "live", role: "builder", ...ASTRA, age: 15, title: { uk: "Пошук деталі за номером із помилками", en: "Part-number search that forgives typos" } },
  { id: "packages", project: "kestrel", state: "live", role: "merger", ...SONNET, age: 18, title: { uk: "Пакети для Linux і macOS", en: "Packages for Linux and macOS" } },
  { id: "segments", project: "quarry", state: "live", role: "reviewer", ...ASTRA, age: 21, title: { uk: "Злиття сегментів під навантаженням", en: "Segment merge under load" } },
  { id: "saturday", project: "harbor", state: "live", role: "neutral", ...OPUS, age: 26, title: { uk: "Чому в суботу зріс час відповіді", en: "Why response time rose on Saturday" } },
  { id: "stock", project: "parts", state: "live", role: "verifier", ...OPUS, age: 34, title: { uk: "Залишки на складі не збігаються з касою", en: "Stock counts differ from the till" } },
  { id: "f-journal", project: "harbor", state: "form", role: "builder", ...OPUS, age: 9, title: { uk: "Журнал запитів: 30 чи 90\u00a0днів?", en: "Request journal: 30 or 90\u00a0days?" } },
  { id: "f-doubles", project: "bramble", state: "form", role: "builder", ...OPUS, age: 24, title: { uk: "Що робити з дублями контактів під час першої синхронізації?", en: "What should the first sync do with duplicate contacts?" } },
  { id: "pdf", project: "loom", state: "stopped", role: "builder", ...ASTRA, age: 190, title: { uk: "Експорт PDF обривається на великих звітах", en: "PDF export breaks off on large reports" } },
  { id: "indexes", project: "quarry", state: "stopped", role: "reviewer", ...SONNET, age: 8_700, title: { uk: "Перенесення старих індексів", en: "Moving the old indexes" } },
];

/** Tasks nobody works on now: only the project's own board draws them. */
const RESTING: Record<string, { id: string; status: "inbox" | "done"; title: Say; note: Say }[]> = {
  harbor: [
    { id: "h1", status: "inbox", title: { uk: "Сторінка стану для партнерів", en: "Status page for partners" }, note: { uk: "Окрема адреса, оновлення раз на хвилину.", en: "Its own address, refreshed every minute." } },
    { id: "h2", status: "inbox", title: { uk: "Приклади запитів", en: "Request examples" }, note: { uk: "По одному на кожен метод.", en: "One for each method." } },
    { id: "h3", status: "done", title: { uk: "Пошук за датою замовлення", en: "Search by order date" }, note: { uk: "Межі дня за часом складу.", en: "Day limits follow the warehouse clock." } },
    { id: "h4", status: "done", title: { uk: "Стислі відповіді", en: "Compressed answers" }, note: { uk: "Відповіді від 1 МБ стали вчетверо меншими.", en: "Answers above 1 MB are four times smaller." } },
  ],
  parts: [
    { id: "p1", status: "inbox", title: { uk: "Аналоги деталей", en: "Equivalent parts" }, note: { uk: "Показувати під ціною.", en: "Shown under the price." } },
    { id: "p2", status: "inbox", title: { uk: "Друк цінників для складу", en: "Price labels for the warehouse" }, note: { uk: "Формат 58 × 40 мм.", en: "The 58 × 40 mm size." } },
    { id: "p3", status: "done", title: { uk: "Фільтр за маркою трактора", en: "Filter by tractor make" }, note: { uk: "Список марок береться з каталогу.", en: "Makes come from the catalogue." } },
    { id: "p4", status: "done", title: { uk: "Кошик не губить позиції", en: "The basket keeps its items" }, note: { uk: "Зберігається 14 днів.", en: "Kept for 14 days." } },
    { id: "p5", status: "done", title: { uk: "Сторінка доставки", en: "Delivery page" }, note: { uk: "Тарифи трьох служб.", en: "Rates of three carriers." } },
  ],
};

/** What a crowded installation adds: the longest words and every state a card or a stop has. */
const CROWD: readonly Work[] = [
  ...Array.from({ length: 18 }, (_, index): Work => ({
    id: `crowd-${index}`, project: ["loom", "cobalt", "clubs", "vesper", "thistle", "trellis"][index % 6]!, state: "live", role: ["builder", "reviewer", "verifier"][index % 3]!, ...[OPUS, ASTRA, SONNET][index % 3]!, age: 38 + index * 7,
    title: [
      { uk: "Перевірка розрахунку знижок для постійних покупців із кількома картками лояльності", en: "Checking the discount maths for regular customers with several loyalty cards" },
      { uk: "Звіт за місяць", en: "The monthly report" },
      { uk: "Сповіщення про затримку доставки", en: "Notices of a late delivery" },
    ][index % 3]!,
  })),
  ...Array.from({ length: 7 }, (_, index): Work => ({
    id: `crowd-form-${index}`, project: ["trellis", "parts", "loom"][index % 3]!, state: "form", role: "builder", ...OPUS, age: 40 + index * 55,
    title: index % 2 ? { uk: "Лишити стару адресу?", en: "Keep the old address?" } : { uk: "Чи показувати ціну без податку поруч із ціною для оптових покупців на сторінці товару?", en: "Should the product page show the price before tax beside the wholesale price?" },
  })),
];

export interface FleetTools {
  now: number;
  uk: boolean;
  scene: string | null;
  conversation: (id: string, title: string, over: Record<string, unknown>) => FileEntry;
  working: (over: Record<string, unknown>) => Record<string, unknown>;
  task: (id: string, status: TaskStatus, title: string, description: string, updatedAgo: number, members: FileEntry[], over: Partial<BoardTask>) => BoardTask;
  stage: (id: string, roleId: string, next: string | null, over?: Record<string, unknown>) => unknown;
  attempt: (n: number, state: string, file: FileEntry | null, over?: Record<string, unknown>) => unknown;
  pipeline: (id: string, task: string, taskId: string, state: string, stages: unknown[], runs: unknown[], cursor: unknown, over: Record<string, unknown>) => Pipeline;
}

export interface OverviewFleet {
  files: FileEntry[];
  tasks: BoardTask[];
  pipelines: Pipeline[];
  forms: PrototypeReviewNotice[];
  catalog: { project: string; displayName: string; conversations: number; smt: number; projectRoot: string }[];
  crowned: string[];
}

export function overviewFleet({ now, uk, scene, conversation, working, task, stage, attempt, pipeline }: FleetTools): OverviewFleet {
  const say = (text: Say) => (uk ? text.uk : text.en);
  const iso = (minutes: number) => new Date((now - minutes * 60) * 1_000).toISOString();
  const more = scene === "forty" ? Array.from({ length: 24 }, (_, index): Project => ({ key: `quiet-${index}`, name: same(`${["Amber", "Basalt", "Cedar", "Dune", "Elder", "Fjord"][index % 6]} ${["Archive", "Bridge", "Console", "Depot"][index % 4]}`), recent: 60_000 + index * 1_440, conversations: 1 + index })) : [];
  const projects = [...PROJECTS, ...more];
  const names = new Map(projects.map((project) => [project.key, say(project.name)]));
  const work = [...WORK, ...(scene === "crowd" ? CROWD : [])].filter(({ state }) => (scene === "idle" ? state === "stopped" : scene !== "empty-column" || state !== "form"));
  const files: FileEntry[] = [], tasks: BoardTask[] = [], pipelines: Pipeline[] = [], forms: PrototypeReviewNotice[] = [];
  const talk = (id: string, item: Pick<Work, "project" | "engine" | "model" | "worktree">, title: string, over: Record<string, unknown>) => {
    const file = conversation(`fleet-${id}`, title, { project: item.project, projectName: names.get(item.project), engine: item.engine, fmt: item.engine, root: item.engine === "codex" ? "codex-sessions" : "claude-projects", model: item.model, ...(item.worktree ? { worktree: item.worktree } : {}), ...over });
    files.push(file);
    return file;
  };
  const busy = (age: number, index: number) => working({ pid: 5_100 + index, mtime: now - 5, lastTurn: { startedAt: (now - age * 60) * 1_000, endedAt: null } });
  const rested = (age: number) => ({ mtime: now - age * 60, lastTurn: { startedAt: (now - (age + 12) * 60) * 1_000, endedAt: (now - age * 60) * 1_000 } });
  work.forEach((item, index) => {
    const title = say(item.title);
    if (item.state === "live" && item.role === "neutral") {
      talk(item.id, item, title, busy(item.age, index));
      return;
    }
    const file = talk(item.id, item, title, item.state === "live" ? busy(item.age, index) : rested(item.age));
    const taskId = `fleet-${item.id}`, stageId = item.role;
    const crew = scene === "crowd" && item.id === "prices" ? (["reviewer", "tester", "documenter"] as const).map((role, at) => talk(`${item.id}-${role}`, item, `${role} ${at}`, { ...busy(item.age + 2 + at, 60 + at), durableLineage: { role, memberships: [] } })) : [];
    const state = item.state === "live" ? "running" : item.state === "form" ? "passed" : "failed";
    const lane = pipeline(`lane-${item.id}`, title, taskId, item.state === "live" ? "running" : item.state === "form" ? "completed" : "needs_decision",
      [stage(stageId, item.role, null, { kind: "run" })],
      [{ stageId, attempts: [attempt(1, state, file, { startedAt: iso(item.age + (item.state === "live" ? 0 : 12)), completedAt: item.state === "live" ? null : iso(item.age), ...(item.state === "stopped" ? { error: "exit 1" } : {}) })] }],
      { stageId, state: item.state === "live" ? "running" : "completed", input: null, activatedBy: null },
      { project: item.project, createdAt: iso(item.age + 20), closedAt: item.state === "form" ? iso(item.age) : null });
    if (item.state === "stopped") lane.attentionRoute = { key: laneRouteKey(lane, "lane-decision"), owner: "seat", seat: "conversation_seat" };
    pipelines.push(lane);
    if (item.state === "form") {
      const reviewId = `pr_${String(index).padStart(2, "0").repeat(16)}`;
      forms.push({ id: `prototype:${reviewId}`, project: item.project, taskId: null, reviewId, title, asks: "questions", createdAt: iso(item.age), target: { kind: "seat-decision", project: item.project, reviewId }, source: { conversationId: file.conversationId ?? null, pipelineId: lane.id, stageId } } as PrototypeReviewNotice);
      return;
    }
    tasks.push(task(taskId, "assigned", title, "", Math.min(item.age, 600) * 60, [file, ...crew], { project: item.project }));
  });
  for (const [project, resting] of Object.entries(RESTING)) for (const item of resting) tasks.push(task(`fleet-${item.id}`, item.status, say(item.title), say(item.note), 300 * 60, [], { project }));
  if (scene === "crowd") {
    talk("seat", { project: "harbor", ...OPUS }, "Harbor orchestrator", { ...busy(5, 90), seat: true });
    /* A stop nobody has yet, one whose question waits on its card, and a lane between two agents. */
    const stopped = (id: string, project: string, title: Say, over: Record<string, unknown> = {}, attemptOver: Record<string, unknown> = {}) => {
      const taskId = `fleet-${id}`;
      pipelines.push(pipeline(`lane-${id}`, say(title), taskId, "needs_decision", [stage("builder", "builder", null, { kind: "run" })],
        [{ stageId: "builder", attempts: [attempt(1, "failed", null, { startedAt: iso(90), completedAt: iso(70), error: "exit 1", ...attemptOver })] }],
        { stageId: "builder", state: "completed", input: null, activatedBy: null }, { project, createdAt: iso(120), ...over }));
      tasks.push(task(taskId, "assigned", say(title), "", 70 * 60, [], { project }));
    };
    stopped("nobody", "cobalt", { uk: "Рахунки з від’ємною сумою після повернення товару", en: "Invoices below zero after a return" });
    for (let index = 0; index < 14; index += 1) stopped(`stood-${index}`, ["vesper", "thistle", "flint"][index % 3]!, { uk: `Перенесення сховища, частина ${index + 1}`, en: `Moving the storage, part ${index + 1}` });
    pipelines.push(pipeline("lane-between", "between", "fleet-between", "running", [stage("builder", "builder", "reviewer", { kind: "run" }), stage("reviewer", "reviewer", null, { kind: "run" })],
      [{ stageId: "builder", attempts: [attempt(1, "passed", null, { startedAt: iso(30), completedAt: iso(1) })] }],
      { stageId: "reviewer", state: "pending", input: null, activatedBy: null }, { project: "flint", createdAt: iso(40) }));
    tasks.push(task("fleet-between", "assigned", say({ uk: "Лічильники за добу", en: "Daily counters" }), "", 60, [], { project: "flint" }));
  }
  return {
    files, tasks, pipelines, forms,
    catalog: projects.map((project) => ({ project: project.key, displayName: say(project.name), conversations: project.conversations, smt: now - project.recent * 60, projectRoot: `/srv/projects/${project.key}` })),
    crowned: projects.filter(({ pinned }) => pinned).map(({ key }) => key),
  };
}

/** What `/api/search/transcripts` answers over the fleet: any query finds these but `zzz`. */
export function fleetMessages(query: string, now: number, uk: boolean) {
  const words = query.trim().toLocaleLowerCase();
  if (words.includes("zzz")) return [];
  const marked = `${SNIPPET_MATCH_OPEN}${query.trim()}${SNIPPET_MATCH_CLOSE}`;
  const row = (at: number, project: string, title: Say, speaker: "user" | "assistant", before: Say, after: Say) => ({
    transcriptPath: `/repo/fleet-found-${at}.jsonl`, byteOffset: at, project, title: uk ? title.uk : title.en, timestamp: now - at * 60, speaker,
    snippet: `${uk ? before.uk : before.en} ${marked} ${uk ? after.uk : after.en}`,
  });
  return [
    row(14, "harbor", { uk: "Повтор вебхуків після збою", en: "Webhook retries after an outage" }, "assistant", { uk: "Перевіряю чергу повторів:", en: "Checking the retry queue:" }, { uk: "доходить до партнера з третьої спроби.", en: "reaches the partner on the third attempt." }),
    row(190, "cobalt", { uk: "Рахунки за жовтень", en: "October invoices" }, "user", { uk: "Чому", en: "Why does" }, { uk: "не збігається із сумою в банку?", en: "differ from the amount at the bank?" }),
    row(4_300, "parts", { uk: "Каталог для гуртових покупців і відображення залишків на трьох складах", en: "A catalogue for wholesale customers with the stock of three warehouses" }, "assistant", { uk: "У таблиці є", en: "The table has" }, { uk: "для кожної моделі трактора.", en: "for every tractor model." }),
  ];
}
