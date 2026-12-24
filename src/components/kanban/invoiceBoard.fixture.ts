import type { FileEntry } from "@/lib/types";
import type { TaskSpendProvider, TaskSpendSummary } from "@/lib/activity/taskLimitSpendTypes";
import { laneNeedKind, laneRouteKey } from "@/lib/attention/routeTypes";
import { buildPipeline } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import { cpuQueueDetail } from "@/lib/runtime/cpuQueueText";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";

/*
 * One invented project as the server answers it (docs/design/board-rewrite):
 * the scenes the design was drawn with, on real records, for the desktop's and
 * the phone's drivers alike. The awkward cases are here on purpose: titles of
 * three lines, a lane of seven stages, lanes that wait for five different
 * reasons, a task with three open pipelines, fourteen finished cards and an
 * empty column. Every text is a [uk, en] pair.
 */

export const INVOICE_NOW = Date.parse("2026-12-21T16:05:00Z");
export const INVOICE_PROJECT = "atlas";

export type Say = readonly [uk: string, en: string];
export type Lang = "en" | "uk";
type Attempt = Pipeline["runs"][number]["attempts"][number];
type Stand = "run" | "ask" | "publish" | "queue" | "fail" | "pause" | "conflict" | "merged" | "draft";

export const OPUS = "claude-opus-5-6", SONNET = "claude-sonnet-5-6", ASTRA = "gpt-6.3-astra", TERRA = "gpt-6.1-terra";
const ROLE: Record<string, string> = { plan: "architect", design: "designer", critic: "visual-critic", build: "builder", review: "reviewer", fix: "builder", verify: "verifier", merge: "cleaner" };
const MODEL: Record<string, string> = { plan: OPUS, design: SONNET, critic: ASTRA, build: OPUS, review: ASTRA, fix: SONNET, verify: TERRA, merge: SONNET };
const SEAT = "conversation_invoice-seat";

export const at = (minutes: number) => new Date(INVOICE_NOW - minutes * 60_000).toISOString();
const engineOf = (model: string) => (model.startsWith("gpt") ? "codex" as const : "claude" as const);
export const roleOf = (stage: string) => ({ roleId: ROLE[stage]! as "builder", engine: engineOf(MODEL[stage]!), model: MODEL[stage]!, effort: "high", access: stage === "review" ? "read-only" as const : "read-write" as const, promptScaffold: null as unknown as string });

interface Lane {
  id?: string;
  title?: Say;
  stages: string[];
  /** How many stages passed, and what stands after them. */
  passed: number;
  stand: Stand;
  /** Minutes since that began. */
  since: number;
  question?: Say;
  pr?: number;
}

interface Scene {
  id: string;
  status: TaskStatus;
  title: Say;
  lanes?: Lane[];
  percent?: number;
  note?: { at: number; text: Say };
  summary?: { head: Say; text: Say; left?: Say };
  pictures?: string[];
  spent?: Array<readonly [model: string, tokens: number, usd: number | null]>;
  /** A conversation that works on the task outside any pipeline. */
  loose?: { title: Say; since: number };
  due?: number;
  created?: number;
}

const SCENES: Scene[] = [
  {
    id: "signature", status: "assigned", percent: 45,
    title: ["Перевірка підпису вхідних запитів від платіжного сервісу, щоб чужий запит не міг закрити рахунок", "Check the signature on incoming payment requests so a forged one cannot close an invoice"],
    lanes: [{ stages: ["plan", "build", "review"], passed: 1, stand: "ask", since: 8, question: ["Відхиляти запити без підпису одразу чи місяць лише записувати їх?", "Reject unsigned requests now, or only log them for a month?"] }],
    note: { at: 8, text: ["Старий модуль складу шле 40 запитів без підпису на день.", "The old warehouse module sends 40 unsigned requests a day."] },
    summary: {
      head: ["Чужий запит уже не закриє рахунок", "A forged request can no longer close an invoice"],
      text: ["Підпис перевіряється до того, як система читає суму. Старий модуль складу підпису ще не ставить.", "The signature is checked before the amount is read. The old warehouse module does not sign its requests yet."],
      left: ["дописати Build, потім Review.", "the rest of Build, then Review."],
    },
    spent: [[OPUS, 610_000, 2.12], [ASTRA, 90_000, 0.17]],
  },
  {
    id: "webhook", status: "assigned", percent: 60,
    title: ["Оплата рахунків через webhook із повторною спробою після збою банку та захистом від подвійного списання", "Invoice payment by webhook with a retry after a bank failure and protection from double charging"],
    lanes: [{ stages: ["plan", "design", "critic", "build", "review", "fix", "verify"], passed: 3, stand: "run", since: 14 }],
    note: { at: 14, text: ["Critic прийняв екран повтору. Клієнт бачить, коли буде наступна спроба.", "Critic accepted the retry screen. The client sees when the next try comes."] },
    summary: {
      head: ["Рахунок закривається сам, щойно банк підтвердив оплату", "The invoice closes itself once the bank confirms"],
      text: ["Якщо банк не відповів, система пробує ще тричі протягом години. Той самий платіж двічі не зараховується.", "If the bank does not answer, the system tries three more times within an hour. The same payment is never counted twice."],
      left: ["повтор після збою, Review і перевірка на телефоні.", "the retry itself, Review and a check on a phone."],
    },
    pictures: ["retry", "webhook", "invoice"],
    spent: [[OPUS, 820_000, 2.84], [SONNET, 280_000, 0.42], [ASTRA, 240_000, 0.45], [TERRA, 60_000, null]],
  },
  {
    id: "report", status: "assigned", percent: 80,
    title: ["Експорт квартального звіту в PDF", "Quarterly report export to PDF"],
    lanes: [{ stages: ["plan", "build", "review"], passed: 2, stand: "publish", since: 1, pr: 418 }],
    note: { at: 3, text: ["Звіт на 12 сторінок збирається за 3 секунди, графіки в друці чіткі.", "The 12-page report is built in 3 seconds and the charts print sharp."] },
    pictures: ["report"], spent: [[SONNET, 120_000, 0.18], [OPUS, 560_000, 1.93]],
  },
  {
    id: "parser", status: "assigned", percent: 70,
    title: ["Оновити парсер накладних для двосторонніх сканів", "Update the receipt parser for two-sided scans"],
    lanes: [{ stages: ["build", "review"], passed: 1, stand: "queue", since: 7 }],
    spent: [[SONNET, 340_000, 0.51]],
  },
  {
    id: "overdue", status: "assigned", percent: 55, due: 3 * 24 * 60,
    title: ["Підсвітити прострочені рахунки в списку", "Highlight overdue invoices in the list"],
    lanes: [{ stages: ["build", "review"], passed: 0, stand: "fail", since: 9 }],
    spent: [[SONNET, 210_000, 0.32], [ASTRA, 40_000, 0.08]],
  },
  {
    id: "clients", status: "assigned", percent: 35,
    title: ["Перенести довідник клієнтів без зупинки кас", "Move the client directory without stopping the tills"],
    lanes: [{ stages: ["plan", "build", "review"], passed: 1, stand: "pause", since: 40 }],
    pictures: ["tills"], spent: [[OPUS, 150_000, 0.52], [SONNET, 270_000, 0.41]],
  },
  {
    id: "print", status: "assigned", percent: 90,
    title: ["Темна тема для друкованих форм", "Dark theme for the printed forms"],
    lanes: [{ stages: ["build", "review"], passed: 2, stand: "conflict", since: 6, pr: 409 }],
    spent: [[SONNET, 310_000, 0.47], [OPUS, 95_000, 0.33]],
  },
  {
    id: "prices", status: "assigned",
    title: ["Ціни з бази: каса, сайт і друк етикеток", "Prices from the database: till, site and label printing"],
    lanes: [
      { id: "till", title: ["Каса читає ціну з бази", "The till reads the price from the database"], stages: ["build", "review"], passed: 1, stand: "run", since: 5 },
      { id: "site", title: ["Сайт показує ціну з бази після кожного оновлення складу", "The site shows the database price after every stock update"], stages: ["plan", "build", "review", "verify"], passed: 1, stand: "publish", since: 2 },
      { id: "labels", title: ["Етикетки друкуються з нової ціни", "Labels print from the new price"], stages: ["build", "review"], passed: 0, stand: "pause", since: 55 },
      { id: "base", title: ["Таблиця цін у базі", "The price table in the database"], stages: ["build", "review"], passed: 2, stand: "merged", since: 26 * 60, pr: 399 },
    ],
    spent: [[OPUS, 480_000, 1.61]],
  },
  {
    id: "zeros", status: "assigned",
    title: ["Чому пошук губить нулі на початку номера накладної", "Why search drops the leading zeros of a receipt number"],
    loose: { title: ["Перевіряє індекс пошуку", "Checking the search index"], since: 4 }, spent: [[ASTRA, 70_000, 0.13]],
  },
  {
    id: "reminder", status: "inbox",
    title: ["Нагадування клієнту за три дні до оплати з посиланням на рахунок", "Remind the client three days before payment with a link to the invoice"],
    lanes: [{ stages: ["plan", "build", "review"], passed: 0, stand: "draft", since: 30 }],
  },
  { id: "labels", status: "inbox", title: ["Друк етикеток 58 мм для складу", "Print 58 mm labels for the warehouse"], pictures: ["label"], created: 90 },
  { id: "handbook", status: "inbox", title: ["Звести довідку касира в одну сторінку", "Fit the cashier's guide on one page"], due: 3 * 24 * 60, created: 5 * 24 * 60 },
  { id: "letters", status: "inbox", title: ["Листи про борг англійською", "Debt letters in English"], created: 6 * 24 * 60 },
  { id: "rounding", status: "inbox", title: ["Перевірити округлення копійок у знижках для гуртових замовлень понад сто позицій", "Check how pennies are rounded in discounts on wholesale orders of over a hundred lines"], created: 7 * 24 * 60 },
  ...([
    ["receipt-mail", ["Чек на пошту одразу після оплати", "Email the receipt right after payment"], 406, 3, 3],
    ["currency", ["Курс валют із банку раз на годину", "Exchange rates from the bank every hour"], 403, 6, 2],
    ["roles", ["Окремі права для бухгалтера та касира", "Separate rights for the accountant and the cashier"], 401, 24, 4],
    ["filters", ["Зберігати фільтри списку рахунків між сеансами", "Keep the invoice list filters between sessions"], 398, 27, 2],
    ["logo", ["Логотип клієнта на рахунку", "The client's logo on the invoice"], 396, 30, 2],
    ["stock", ["Залишки складу поруч із ціною", "Stock next to the price"], 392, 33, 3],
    ["vat", ["Номер платника ПДВ у шапці", "The VAT number in the header"], 389, 38, 2],
    ["backup", ["Нічна копія бази з перевіркою відновлення", "Nightly backup with a restore check"], 385, 44, 3],
    ["undo", ["Скасувати видалення рахунку", "Undo deleting an invoice"], 382, 49, 2],
    ["csv", ["Імпорт клієнтів із таблиці", "Import clients from a spreadsheet"], 377, 54, 3],
    ["shift", ["Звіт касової зміни", "The till shift report"], 371, 58, 2],
    ["search", ["Пошук рахунку за сумою", "Find an invoice by amount"], 366, 62, 2],
    ["lock", ["Закрити зміну без інтернету", "Close a shift offline"], 360, 66, 3],
    ["tips", ["Чайові окремим рядком", "Tips on a line of their own"], 355, 69, 2],
  ] as Array<[string, Say, number, number, number]>).map(([id, title, pr, hours, count]): Scene => ({
    id, status: "done", title,
    lanes: [{ stages: (count === 4 ? ["plan", "build", "review", "verify"] : count === 3 ? ["plan", "build", "review"] : ["build", "review"]), passed: count, stand: "merged", since: hours * 60, pr }],
    spent: [[SONNET, 110_000 * count, 0.17 * count]], ...(id === "logo" ? { pictures: ["invoice"] } : {}),
  })),
];

const laneId = (scene: Scene, lane: Lane) => `lane-${scene.id}${lane.id ? `-${lane.id}` : ""}`;

export function file(id: string, title: string, model: string, over: Partial<FileEntry> = {}): FileEntry {
  const engine = engineOf(model);
  return {
    path: `/fixture/${id}.jsonl`, root: engine === "codex" ? "codex-sessions" : "claude-projects", name: `${id}.jsonl`, project: INVOICE_PROJECT, title, engine, kind: "session", fmt: engine, parent: null,
    mtime: INVOICE_NOW / 1000 - 1200, size: 100, activity: "recent", proc: null, pid: null, model, pendingQuestion: null, waitingInput: null, conversationId: `conversation_${id}`, ...over,
  } as FileEntry;
}

export const busy = (since: number): Partial<FileEntry> => ({
  mtime: INVOICE_NOW / 1000 - 20, lastAgentWorkAt: INVOICE_NOW - 20_000, activity: "live", proc: "running", pid: 4401,
  lastTurn: { startedAt: INVOICE_NOW - since * 60_000, endedAt: null }, agentActivity: { lastRecordAt: INVOICE_NOW - 1000, checking: false, check: null },
} as Partial<FileEntry>);

function laneOf(scene: Scene, spec: Lane, say: (text: Say) => string): { pipeline: Pipeline; files: FileEntry[] } {
  const id = laneId(scene, spec);
  const files: FileEntry[] = [];
  const begun = spec.since + spec.passed * 22 + 20;
  const pipeline = buildPipeline({
    id, task: say(spec.title ?? scene.title), taskIds: [scene.id], project: INVOICE_PROJECT, repoDir: "/fixture/atlas", srcPath: null, srcConversationId: null, now: at(begun),
    stages: spec.stages.map((stage, index) => ({ id: stage, kind: "run" as const, prompt: `${stage}.`, next: spec.stages[index + 1] ?? null, role: { roleId: ROLE[stage]! as "builder" }, effectiveRole: roleOf(stage) })),
  });
  const attempt = (stage: string, from: number, to: number | null, over: Partial<Attempt>, own: Partial<FileEntry> = {}): Attempt => {
    const member = file(`${id}-${stage}`, `${stage[0]!.toUpperCase()}${stage.slice(1)}`, MODEL[stage]!, { mtime: INVOICE_NOW / 1000 - (to ?? 0) * 60 - 20, lastAgentWorkAt: INVOICE_NOW - (to ?? 0) * 60_000, lastTurn: { startedAt: INVOICE_NOW - from * 60_000, endedAt: to === null ? null : INVOICE_NOW - to * 60_000 }, ...own });
    files.push(member);
    return {
      n: 1, effectiveRole: roleOf(stage), launchId: null, conversationId: member.conversationId!, sessionId: null, agentPath: member.path, paneId: null, flowId: null, input: null, output: null, activatedBy: null, error: null,
      verdict: null, startedAt: at(from), completedAt: to === null ? null : at(to), state: "running", ...over,
    } as Attempt;
  };
  const pass = { status: "pass" as const, findings: [] };
  const passedRuns = spec.stages.slice(0, spec.passed).map((stage, index) => {
    const from = spec.since + (spec.passed - index) * 22;
    return { stageId: stage, attempts: [attempt(stage, from, index === spec.passed - 1 ? spec.since : from - 20, { state: "passed", verdict: pass })] };
  });
  const now = spec.stages[spec.passed];
  const cursor = (stageId: string, state: string) => ({ stageId, state, input: null, activatedBy: null }) as Pipeline["cursor"];
  const settle = (over: Partial<Pipeline>, last: Attempt[] = []) => Object.assign(pipeline, { runs: [...passedRuns, ...(last.length ? [{ stageId: now!, attempts: last }] : [])], ...over });
  const merge = (state: string, over: Record<string, unknown>) => ({
    state, by: "auto-merge", repository: "acme/atlas", prNumber: spec.pr, policyChangedAt: at(5000), reviewedHead: "0", chain: ["0"], updates: [], seenChecks: [], head: null, headSeenAt: null, lastChecks: null, readAt: at(1), nextReadAt: null,
    requestedAt: at(spec.since + 5), mergedHead: null, mergeCommit: null, method: null, mergedAt: null, attempts: 0, reason: null, blockedAt: null, updatedAt: at(spec.since), ...over,
  }) as unknown as Pipeline["merge"];
  const seat = (lane: Pipeline) => { lane.attentionRoute = { key: laneRouteKey(lane, laneNeedKind(lane)!), owner: "seat", seat: SEAT }; };
  const lastPassed = spec.stages[spec.passed - 1]!;
  switch (spec.stand) {
    case "draft": settle({ state: "draft", cursor: null }); break;
    case "run": settle({ state: "running", cursor: cursor(now!, "running") }, [attempt(now!, spec.since, null, {}, busy(spec.since))]); break;
    case "publish": settle({ state: "running", cursor: cursor(lastPassed, "committing"), stateDetail: "accepted head verification and publication pending" }); break;
    case "queue": settle({ state: "running", cursor: cursor(lastPassed, "committing"), stateDetail: cpuQueueDetail(3, spec.since * 60_000, undefined, "high") }); break;
    case "pause": settle({ state: "paused", pausedState: "running", pausedAt: at(spec.since), stateDetail: "paused", pause: { reason: "Waits for the webhook", actor: { kind: "agent", role: "orchestrator", conversationId: SEAT, designatedSeat: true } }, cursor: cursor(now!, "running") }, [attempt(now!, spec.since + 30, spec.since, { state: "running", completedAt: null })]); break;
    case "ask": settle({ state: "needs_decision", cursor: cursor(now!, "needs_decision") }, [attempt(now!, spec.since + 30, spec.since, { state: "needs_decision", verdict: { status: "needs_decision", findings: [] }, report: { verdict: { status: "needs_decision", findings: [] }, summary: say(spec.question!) } as unknown as Attempt["report"] })]); break;
    case "fail": {
      const why = "publishing the passed stage: the type check failed with 2 errors";
      settle({ state: "needs_decision", cursor: cursor(now!, "needs_decision"), stateDetail: why }, [attempt(now!, spec.since + 30, spec.since, { state: "failed", error: why })]);
      seat(pipeline);
      break;
    }
    case "conflict": settle({ state: "completed", cursor: null, closedAt: at(spec.since + 5), stateDetail: "completed", merge: merge("blocked", { reason: "conflict with the base branch", blockedAt: at(spec.since) }) }); seat(pipeline); break;
    case "merged": settle({ state: "completed", cursor: null, closedAt: at(spec.since + 5), stateDetail: "completed", merge: merge("merged", { mergedAt: at(spec.since) }) }); break;
  }
  return { pipeline, files };
}

export function spentOf(rows: NonNullable<Scene["spent"]>): TaskSpendSummary {
  const providers = (["claude", "codex"] as const).flatMap((engine): TaskSpendProvider[] => {
    const own = rows.filter(([model]) => engineOf(model) === engine);
    if (!own.length) return [];
    const sum = (pick: (row: (typeof own)[number]) => number) => own.reduce((total, row) => total + pick(row), 0);
    return [{
      engine, weeklyPp: 0, tokens: sum(([, tokens]) => tokens), bound: "approx", floor: null, basis: "measured", range: null, budgets: [], outsideBudget: false,
      apiUsd: sum(([, , usd]) => usd ?? 0), apiPricedTokens: sum(([, tokens, usd]) => (usd === null ? 0 : tokens)), unpricedModels: own.filter(([, , usd]) => usd === null).map(([model]) => model),
      unpricedTokens: sum(([, tokens, usd]) => (usd === null ? tokens : 0)), issues: [], accounts: null,
      models: own.map(([model, tokens, usd]) => ({ model, tokens, apiUsd: usd, apiPricedTokens: usd === null ? 0 : tokens })),
    }];
  });
  return { providers };
}

/* Small drawn screenshots: they stand for attached pictures, so they keep their own light paper in both themes. */
const DRAWN: Record<string, string> = {
  retry: '<rect x="46" y="8" width="68" height="84" rx="8" fill="#fff" stroke="#dcdfe6"/><circle cx="80" cy="38" r="17" fill="none" stroke="#dcdfe6" stroke-width="4"/><path d="M80 21a17 17 0 1 1-14.7 25.5" fill="none" stroke="#2f7d5b" stroke-width="4" stroke-linecap="round"/><text x="80" y="41.5" text-anchor="middle" font-size="9" font-weight="700" fill="#22252e">0:42</text><rect x="56" y="73" width="48" height="12" rx="4" fill="#2f7d5b"/>',
  webhook: `<rect x="10" y="9" width="140" height="82" rx="5" fill="#fff" stroke="#dcdfe6"/><path d="M10 14a5 5 0 0 1 5-5h130a5 5 0 0 1 5 5v8H10z" fill="#22304a"/>${[62, 48, 70, 54, 66].map((width, index) => `<circle cx="20" cy="${31 + index * 12}" r="2.4" fill="${index === 2 ? "#c2453d" : "#2f7d5b"}"/><rect x="46" y="${29 + index * 12}" width="${width}" height="4" rx="2" fill="#dcdfe6"/>`).join("")}`,
  invoice: `<rect x="38" y="6" width="84" height="88" rx="3" fill="#fff" stroke="#dcdfe6"/><rect x="46" y="13" width="14" height="14" rx="3" fill="#d2762c"/>${[0, 1, 2, 3].map((row) => `<rect x="46" y="${38 + row * 8}" width="${36 - (row % 2) * 8}" height="3" fill="#dcdfe6"/><rect x="100" y="${38 + row * 8}" width="14" height="3" fill="#c9ced9"/>`).join("")}<path d="M46 71h68" stroke="#dcdfe6"/><text x="114" y="82" text-anchor="end" font-size="8" font-weight="700" fill="#22252e">12 480</text>`,
  report: `<rect x="20" y="6" width="72" height="88" rx="3" fill="#fff" stroke="#dcdfe6"/><rect x="98" y="6" width="42" height="88" rx="3" fill="#fff" stroke="#dcdfe6"/>${[18, 26, 22, 34, 30, 41].map((height, index) => `<rect x="${28 + index * 10}" y="${80 - height}" width="6" height="${height}" rx="1.5" fill="${index === 5 ? "#2f64b5" : "#a9c1e6"}"/>`).join("")}<path d="M26 80.5h60" stroke="#dcdfe6"/>`,
  label: `<rect x="38" y="14" width="84" height="72" rx="5" fill="#fff" stroke="#dcdfe6"/><text x="46" y="32" font-size="8" font-weight="700" fill="#22252e">58</text>${[0, 6, 11, 18, 24, 29, 36, 43, 48, 55].map((x, index) => `<rect x="${48 + x}" y="46" width="${1 + (index % 3)}" height="26" fill="#22252e"/>`).join("")}`,
  tills: `<rect x="10" y="12" width="140" height="76" rx="5" fill="#fff" stroke="#dcdfe6"/>${[1, 1, 0.45, 0].map((share, index) => `<rect x="20" y="${24.5 + index * 17}" width="118" height="5" rx="2.5" fill="#dcdfe6"/><rect x="20" y="${24.5 + index * 17}" width="${118 * share}" height="5" rx="2.5" fill="${share === 1 ? "#2f7d5b" : "#d2a02c"}"/>`).join("")}`,
};

/** The project in one language: what `/api/files` and `/api/tasks` answer. */
export function invoiceRecords(lang: Lang): { tasks: BoardTask[]; pipelines: Pipeline[]; files: FileEntry[] } {
  const say = (text: Say) => text[lang === "uk" ? 0 : 1];
  const pipelines: Pipeline[] = [], tasks: BoardTask[] = [];
  const files: FileEntry[] = [file("invoice-seat", say(["Стежить за оплатою рахунків", "Watching the invoice payments"]), OPUS, busy(7))];
  const agent = { kind: "agent" as const, role: "orchestrator", conversationId: SEAT, designatedSeat: true as const };
  for (const [index, scene] of SCENES.entries()) {
    const lanes = (scene.lanes ?? []).map((lane) => laneOf(scene, lane, say));
    pipelines.push(...lanes.map((lane) => lane.pipeline));
    files.push(...lanes.flatMap((lane) => lane.files));
    const loose = scene.loose ? file(`talk-${scene.id}`, say(scene.loose.title), ASTRA, busy(scene.loose.since)) : null;
    if (loose) files.push(loose);
    const done = scene.status === "done" ? at(scene.lanes![0]!.since) : null;
    tasks.push({
      id: scene.id, project: INVOICE_PROJECT, text: say(scene.title), status: scene.status, placement: "unplaced", createdAt: at((scene.created ?? 24 * 60) + (scene.lanes?.[0]?.since ?? 0)), updatedAt: done ?? at(scene.created ?? index + 1),
      ...(done ? { doneAt: done } : {}),
      ...(scene.percent ? { progress: { value: scene.percent, setAt: at(5), by: agent } } : {}),
      ...(scene.note ? { note: { text: say(scene.note.text), author: { kind: "orchestrator", conversationId: SEAT }, updatedAt: at(scene.note.at) } } : {}),
      ...(scene.summary ? { summary: { headline: say(scene.summary.head), text: say(scene.summary.text), ...(scene.summary.left ? { left: say(scene.summary.left) } : {}), author: { kind: "orchestrator", conversationId: SEAT }, updatedAt: at(4) } } : {}),
      ...(scene.due ? { dueAt: at(scene.due), dueTz: "UTC" } : {}),
      assignments: loose ? [{ path: loose.path, conversationId: loose.conversationId!, engine: "codex", panePid: null, state: "delivered", error: null, at: at(scene.loose!.since) }] : [],
    } as BoardTask);
  }
  return { tasks, pipelines, files };
}

const LANE_REVISION = "fixture-lane-revision";

export type InvoiceRecords = ReturnType<typeof invoiceRecords>;

/** Every route the scenes answer through the fixture's server; `lang` is read at each request, so one server draws both languages. `read` puts other records over the board's own (openedCard.fixture.ts). */
export function invoiceRoutes(lang: () => Lang, project: (pipelines: Pipeline[]) => unknown[], read: (lang: Lang) => InvoiceRecords = invoiceRecords, spend: ReadonlyArray<readonly [string, TaskSpendSummary]> = []): Record<string, unknown> {
  const pictures = new Map(SCENES.flatMap((scene) => (scene.pictures ? [[scene.id, scene.pictures] as const] : [])));
  const page = (id: string) => (pictures.get(id) ?? []).map((name, index) => ({
    id: `${id}-${name}`, src: `/scene/${name}.svg`, name: `${name}.svg`, ts: INVOICE_NOW - (index + 1) * 600_000, via: "read", source: { kind: "conversation", path: null, title: null }, isNew: false,
  }));
  const spent = new Map([...SCENES.flatMap((scene) => (scene.spent ? [[scene.id, spentOf(scene.spent)] as const] : [])), ...spend]);
  const asked = (request: Request) => (new URL(request.url).searchParams.get("ids") ?? "").split(",").filter(Boolean);
  return {
    "/api/tasks": () => Response.json({ tasks: read(lang()).tasks }),
    "/api/files": (request: Request) => {
      if (request.method === "HEAD") return new Response(null);
      const { tasks, pipelines, files } = read(lang());
      return Response.json({
        files, tasks, flows: [], workflows: [], pipelines: project(pipelines).map((row) => ({ ...(row as Pipeline), boardRevision: LANE_REVISION })),
        projectCatalog: [{ project: INVOICE_PROJECT, displayName: "Atlas", conversations: files.length, smt: INVOICE_NOW / 1000 }], projectCwds: { [INVOICE_PROJECT]: "/fixture/atlas" },
      });
    },
    /* The board carries lanes without their reports; an opened card reads one whole. */
    ...Object.fromEntries(read("en").pipelines.map(({ id }) => [`/api/pipelines/${id}`, () => Response.json({ ok: true, revision: LANE_REVISION, pipeline: read(lang()).pipelines.find((lane) => lane.id === id) })])),
    "/api/orchestrator/seat": () => Response.json({
      seat: {
        project: INVOICE_PROJECT, seatEpoch: 1, conversationId: SEAT, path: `/fixture/invoice-seat.jsonl`, mandate: "Keep the project moving.", promptVersion: null, predecessorConversationId: null, state: "active",
        intent: { clientRequestId: "seat-atlas", mode: "spawn", launchId: null, error: null }, designatedAt: at(9 * 60), activatedAt: at(9 * 60),
      },
      pending: null, exists: true, viewerMcpRegistered: true,
    }),
    "/api/task-spend": (request: Request) => Response.json({ generatedAt: INVOICE_NOW, tasks: Object.fromEntries(asked(request).flatMap((id) => (spent.has(id) ? [[id, spent.get(id)]] : []))) }),
    "/api/task-album": (request: Request) => Response.json({ tasks: Object.fromEntries(asked(request).flatMap((id) => (pictures.has(id) ? [[id, { count: page(id).length, newCount: 0, newestAt: page(id)[0]!.ts }]] : []))) }),
    ...Object.fromEntries([...pictures.keys()].map((id) => [`/api/tasks/${id}/album`, () => Response.json({ items: page(id), total: page(id).length, nextCursor: null, indexing: false, lastOpenedAt: INVOICE_NOW, newCount: 0 })])),
    ...Object.fromEntries(Object.entries(DRAWN).map(([name, drawing]) => [`/scene/${name}.svg`, () => new Response(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 100" width="640" height="400" font-family="sans-serif"><rect width="160" height="100" fill="#eef0f4"/>${drawing}</svg>`, { headers: { "content-type": "image/svg+xml" } })])),
  };
}
