/* Synthetic task and pipeline records for all eight Tracks views. */
import type { WorkLink } from "@/lib/forge/workLinks";
import type { Pipeline, PipelineStageAttempt } from "@/lib/pipelines/types";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import type { RoleId } from "@/lib/roles/types";
import type { BoardTask, TaskColor } from "@/lib/tasks/types";

export const NOW_MS = Date.parse("2026-12-24T14:30:00Z");
const ago = (minutes: number) => new Date(NOW_MS - minutes * 60_000).toISOString();
const at = ago;

export const HOUR = 60, DAY = 24 * HOUR;
/** The conversations that held the project's orchestrator seat: how an answer to a stage is known to be the orchestrator's. */
export const SEATS = ["conversation_seat"];

/* ---------- a pipeline ---------- */

const ROLES = {
  p: { id: "plan", role: "architect", engine: "claude" }, d: { id: "look", role: "visual-critic", engine: "claude" }, c: { id: "code", role: "builder", engine: "codex" },
  r: { id: "review", role: "reviewer", engine: "codex" }, t: { id: "trial", role: "verifier", engine: "claude" }, m: { id: "merge", role: "merger", engine: "codex" }, s: { id: "search", role: "prod-auditor", engine: "codex" },
} as const satisfies Record<string, { id: string; role: RoleId; engine: Engine }>;
export type Engine = "claude" | "codex";
type Letter = keyof typeof ROLES;

/** One attempt of a stage; minutes count back from now. */
export interface Run { of: Letter | "fix"; from: number; to: number | null; engine?: Engine; result?: string; /** The review sent the work back with these. */ back?: string[]; frames?: string[]; /** What its conversation holds, oldest first. */ said?: Array<{ at: number; text: string }> }
/** `name` and `doing` are the short texts of work 1 in DATA.md. */
export type Lane = Pipeline & { name?: string };
export type Attempt = PipelineStageAttempt & { said?: Array<{ at: string; text: string }> };
export type Answer = NonNullable<Pipeline["decisionAnswers"]>[number];

export interface LaneInput {
  id: string; name?: string; title: string;
  /** The stages on the way to the end, a letter for each. */
  way: string;
  /** What each stage does, by its letter. */
  doing?: Partial<Record<Letter | "fix", string>>;
  runs: Run[];
  /** Minutes since it was merged. */
  merged?: number;
  /** Ended without a pull request. */
  ended?: number;
  /** Its review was sent back as often as allowed. */
  spent?: true;
  /** Held since so many minutes. */
  paused?: number;
  answers?: Answer[];
  /** Minutes since the last record in the transcript of the agent at work. */
  quiet?: number;
}

export function lane(task: string, { id, name, title, way, doing = {}, runs, merged, ended, spent, paused, answers, quiet }: LaneInput): { pipeline: Lane; quiet: number } {
  const letters = [...way] as Letter[], reviewed = letters.includes("r");
  const role = (letter: Letter | "fix", engine?: Engine) => { const own = ROLES[letter === "fix" ? "c" : letter]; return { roleId: own.role, engine: engine ?? own.engine, model: null, effort: "high", access: "read-write" }; };
  const idOf = (letter: Letter | "fix") => (letter === "fix" ? "fix" : ROLES[letter].id);
  const engineOf = (letter: Letter | "fix") => runs.findLast((run) => run.of === letter)?.engine;
  const stage = (letter: Letter | "fix", next: string | null) => ({
    id: idOf(letter), kind: "run", prompt: "", next, onFail: letter === "r" ? { to: "fix", maxRounds: 3 } : null, role: { roleId: role(letter).roleId }, effectiveRole: role(letter, engineOf(letter)), ...(doing[letter] ? { doing: doing[letter] } : {}),
  });
  const stages = [...letters.map((letter, at) => stage(letter, letters[at + 1] ? idOf(letters[at + 1]!) : null)), ...(reviewed ? [stage("fix", idOf("r"))] : [])];
  const attempts = new Map<string, unknown[]>(stages.map((one) => [one.id, []]));
  let before: { id: string; n: number; back: boolean } | null = null;
  for (const run of runs) {
    const own = attempts.get(idOf(run.of))!, n = own.length + 1, back = Boolean(run.back);
    const verdict = run.to === null ? null : { status: back ? "fail" : "pass", findings: run.back ?? [], ...(run.frames ? { frames: run.frames.map((path) => ({ path: path + ".png", sha256: "0".repeat(64), width: 390, lang: "uk", theme: "light" })) } : {}) };
    own.push({
      n, state: run.to === null ? "running" : back ? "failed" : "passed", effectiveRole: role(run.of, run.engine), conversationId: `conversation_${id}-${idOf(run.of)}-${n}`, agentPath: `/fixture/${id}-${idOf(run.of)}-${n}.jsonl`,
      startedAt: ago(run.from), completedAt: run.to === null ? null : ago(run.to), activatedBy: before ? { stageId: before.id, attempt: before.n, edge: before.back ? "fail" : "pass" } : null,
      verdict, error: null, report: run.result && run.to !== null ? { at: ago(run.to), verdict, summary: null, result: run.result } : null, said: run.said?.map(({ at, text }) => ({ at: ago(at), text })),
    });
    before = { id: idOf(run.of), n, back };
  }
  const last = runs.at(-1), end = merged ?? ended, over = end !== undefined;
  return { quiet: quiet ?? 1, pipeline: {
    id, ...(name ? { name } : {}), task: title, taskIds: [task], project: "flowers", srcConversationId: null, createdAt: ago((runs[0]?.from ?? 0) + 2), closedAt: over ? ago(end) : null,
    state: over ? "completed" : spent ? "needs_decision" : paused !== undefined ? "paused" : "running", stateDetail: spent ? "fail-edge budget exhausted" : null, ...(paused !== undefined ? { pausedState: "running", pausedAt: ago(paused) } : {}),
    cursor: over || !last ? null : { stageId: idOf(last.of), state: "running", input: null, activatedBy: null }, stages, runs: stages.map((one) => ({ stageId: one.id, attempts: attempts.get(one.id) })),
    decisionAnswers: answers ?? [], ...(merged !== undefined ? { merge: { state: "merged", prNumber: null, mergedAt: ago(merged) } } : {}),
  } as unknown as Lane };
}

/* ---------- a task ---------- */

export interface Shop {
  task: BoardTask & { name?: string };
  lanes: Array<{ pipeline: Lane; quiet: number }>;
  /** What the forge says of each pipeline's pull request, and what Git counts between its base and its head. */
  links: Record<string, WorkLink>;
  changes: Record<string, { added: number; removed: number; files: number }>;
}
type Told = { name?: string; title: string; icon?: string; color?: TaskColor; status?: BoardTask["status"]; made?: number } & Partial<Pick<BoardTask, "hold" | "summary" | "prototypeReviews" | "doneAt">>;
export function shop(id: string, { title, made = DAY, status = "assigned", ...told }: Told, lanes: LaneInput[] = [], more: Partial<Pick<Shop, "links" | "changes">> = {}): Shop {
  return { task: { id, project: "flowers", text: title, status, assignments: [], createdAt: ago(made), updatedAt: ago(1), ...(status === "done" ? { doneAt: ago(60) } : {}), ...told } as unknown as Shop["task"], lanes: lanes.map((one) => lane(id, one)), links: more.links ?? {}, changes: more.changes ?? {} };
}
export const pull = (number: number, state: WorkLink["state"]): WorkLink => ({ key: `acme/flowers#${number}`, kind: "pr", repository: "acme/flowers", number, url: `https://example.invalid/acme/flowers/pull/${number}`, source: "auto", via: ["lane-branch"], state, checkedAt: ago(2) });
export const answer = (stageId: string, attempt: number, minutes: number, question: string, words: string): Answer => ({
  clientRequestId: `${stageId}-${minutes}`, expectedRevision: "1", stageId, attempt, nextAttempt: attempt, question, answer: words, at: ago(minutes), actor: { kind: "agent", role: "worker", conversationId: SEATS[0]! } as unknown as Answer["actor"],
});

type Decider = NonNullable<NonNullable<PrototypeReviewRound["decision"]>["decidedBy"]>;
interface FormInput { id: string; pipelineId: string; stageId: string; asked: number; question: string; options: Array<{ label: string; recommended?: boolean; picture?: string }>; decided?: { by: Decider; option: number; at: number } }
/** A round of questions as its store keeps it, with an answer or still open. */
export const form = ({ id, pipelineId, stageId, asked, question, options, decided }: FormInput): PrototypeReviewRound => ({
  id, title: question, taskId: null, project: "flowers", createdAt: ago(asked), source: { conversationId: null, pipelineId, stageId, attempt: 1 }, publicationKey: id, inputDigest: id,
  variants: options.flatMap((one, at) => (one.picture ? [{ number: at + 1, name: one.label, description: "", videos: [], frames: [{ image: { id: one.picture, mime: "image/png" as const, bytes: 1 }, caption: one.label }] }] : [])),
  questions: [{ id: "q", text: question, options: options.map(({ label, recommended }) => ({ label, ...(recommended ? { recommended } : {}) })), other: true, skippable: false }],
  ...(decided ? { decision: { answers: [{ questionId: "q", options: [decided.option] }], chosen: [], comment: "", at: ago(decided.at), decidedBy: decided.by, delivery: { state: "acknowledged", clientMessageId: id, conversationId: null, text: "" } } } : {}),
});

/** A pipeline whose stage number `at` works since `since` minutes, with those before it passed. */
const going = (id: string, way: string, at: number, since: number, engine: Engine, doing: string, more: Partial<LaneInput> & { frames?: string[] } = {}): LaneInput => {
  const { frames, ...rest } = more, letters = [...way] as Letter[];
  const before = letters.slice(0, at).map((of, i): Run => ({ of, from: since + (at - i) * 25, to: since + (at - i - 1) * 25 + 1, ...(frames && i === at - 1 ? { frames } : {}) }));
  return { id, title: id, way, doing: { [letters[at]!]: doing }, runs: [...before, { of: letters[at]!, from: since, to: null, engine }], ...rest };
};
const one = (id: string, name: string, icon: string, color: TaskColor, lane: LaneInput) => shop(id, { name, title: name, icon, color }, [lane]);

/* ---------- the four that are opened ---------- */

const WEDDING = shop("wedding", {
  name: "Весільні букети", title: "Сторінка весільних букетів із заявкою на дату", icon: "heart", color: "pink", made: 7 * HOUR,
  summary: { headline: "Сторінка вже на сайті, лишилася заявка на дату", text: "", author: { kind: "stage", pipelineId: "page", stageId: "merge", attempt: 1, conversationId: null }, updatedAt: at(64) } as never,
  prototypeReviews: [
    form({ id: "look", pipelineId: "page", stageId: "plan", asked: 372, question: "Яку сторінку робити?", options: [{ label: "Великі фото", recommended: true, picture: "page-photo" }, { label: "Сітка букетів", picture: "page-grid" }, { label: "Темна сторінка", picture: "page-dark" }], decided: { by: { kind: "operator" }, option: 0, at: 358 } }),
    form({ id: "days", pipelineId: "date", stageId: "plan", asked: 131, question: "На скільки днів наперед відкрити календар?", options: [{ label: "90 днів", recommended: true }, { label: "Рік" }], decided: { by: { kind: "legatus", conversationId: "conversation_legatus" }, option: 0, at: 128 } }),
  ],
}, [
  { id: "page", name: "Сторінка", title: "Зробити сторінку весільних букетів за вибраним макетом", way: "pcrm", merged: 176, runs: [
    { of: "p", from: 390, to: 356, result: "Сторінка матиме три частини: букети, ціни й відгуки пар.", frames: ["page-photo", "page-grid", "page-dark"] },
    { of: "c", from: 355, to: 288, result: "Сторінка готова: 12 букетів із великими фото, ціни й шість відгуків.", frames: ["page-phone"] },
    { of: "r", from: 287, to: 262, back: ["P1 — На телефоні ціна обрізана: замість 2 450 ₴ видно 2 45.", "P2 — Третє фото вантажиться вісім секунд.", "P3 — У відгуку пари двічі стоїть те саме ім’я."], result: "Ціна на телефоні обрізана, одне фото вантажиться вісім секунд.", frames: ["price-cut"] },
    { of: "fix", from: 261, to: 224, result: "Ціна вміщується на всіх телефонах, фото стиснуто вп’ятеро.", frames: ["price-whole"] },
    { of: "r", from: 223, to: 201, result: "Зауважень немає: перевірено на чотирьох розмірах екрана." },
    { of: "m", from: 200, to: 176, result: "Сторінка на сайті, старе посилання веде на неї." },
  ] },
  { id: "date", name: "Заявка на дату", title: "Додати до сторінки заявку з вибором дня весілля", way: "pcrm", doing: { fix: "Закриває зайняті дні" },
    answers: [answer("code", 1, 84, "Чи брати передоплату вже в заявці?", "Без передоплати")],
    runs: [
      { of: "p", from: 134, to: 118, result: "Заявка має три поля: день, телефон і побажання." },
      { of: "c", from: 117, to: 52, result: "Заявка працює, флорист отримує її листом.", frames: ["date-form"] },
      { of: "r", from: 51, to: 30, back: ["P1 — Один день можна зайняти двічі: дві пари отримали 14 червня.", "P2 — Після надсилання немає жодного слова, що заявку прийнято."], result: "Один день можна зайняти двічі.", frames: ["date-twice", "date-sent"], said: [
        { at: 47, text: "Надсилаю дві заявки на 14 червня з двох вікон, щоб побачити, чи день закриється." },
        { at: 38, text: "Обидві пройшли. Календар показує день вільним, доки сторінку не оновити." },
        { at: 31, text: "Повертаю в роботу: **два зауваження**, перше важливе. Решту перевірено, там усе гаразд." },
      ] },
      { of: "fix", from: 29, to: null, said: [{ at: 27, text: "Починаю з першого зауваження: день має закриватися одразу, як прийшла заявка." }, { at: 2, text: "День уже закривається для всіх. Перевіряю, що буде, коли дві заявки прийдуть одночасно." }] },
    ] },
], { links: { page: pull(418, "merged"), date: pull(421, "open") }, changes: { page: { added: 412, removed: 36, files: 14 }, date: { added: 196, removed: 12, files: 7 } } });

const CALL = shop("call", { name: "Дзвінок у магазин", title: "Номер магазину має набиратися одним дотиком", icon: "phone-call", color: "lime", status: "done", made: 150, doneAt: at(64), }, [
  { id: "call", title: "Номер магазину має набиратися одним дотиком", way: "c", merged: 64, runs: [{ of: "c", engine: "claude", from: 92, to: 64, result: "Номер на сторінці магазину набирається одним дотиком.", frames: ["call-phone"], said: [{ at: 90, text: "Номер записано звичайним текстом, тому телефон його не впізнає." }, { at: 65, text: "Готово: дотик до номера відкриває набір. Перевірено на двох телефонах." }] }] },
], { links: { call: pull(415, "merged") }, changes: { call: { added: 6, removed: 2, files: 1 } } });

const COLOUR = shop("colour", { name: "Вибір за кольором", title: "Покупець має знаходити букет за кольором", icon: "palette", color: "violet", made: 3 * HOUR,
  prototypeReviews: [form({ id: "swatch", pipelineId: "swatch", stageId: "look", asked: 25, question: "Де показувати кольори?", options: [{ label: "Кола над букетами", recommended: true, picture: "colour-dots" }, { label: "Смуга збоку", picture: "colour-side" }] })],
}, [
  { id: "swatch", name: "Кольори", title: "Намалювати, як обирати букет за кольором", way: "pd", ended: 26, runs: [
    { of: "p", from: 96, to: 71, result: "Вистачить восьми кольорів: ними описано всі букети крамниці." },
    { of: "d", from: 70, to: 26, result: "Два вигляди готові, обидва перевірено на телефоні.", frames: ["colour-dots", "colour-side"], said: [{ at: 60, text: "Восьма фарба зливається з тлом, роблю для неї тонкий обідок." }, { at: 27, text: "Обидва вигляди готові. Питаю, який із них робити." }] },
  ] },
]);

const HOURS = shop("hours", { name: "Години доставки", title: "На сайті мають бути правильні години доставки", icon: "truck", color: "slate", made: 5 * HOUR }, [
  { id: "hours", title: "На сайті мають бути правильні години доставки", way: "pcrm", quiet: 26, doing: { c: "Міняє суботні години" }, runs: [
    { of: "p", from: 119, to: 104, result: "Години записано у трьох місцях, лишиться одне." },
    { of: "c", from: 103, to: null, engine: "claude", said: [{ at: 88, text: "Години беру з розкладу кур’єрів, тоді вони не розійдуться." }, { at: 26, text: "Запускаю перевірку розкладу на всі суботи до кінця року." }] },
  ] },
], { changes: { hours: { added: 58, removed: 41, files: 5 } } });

/* ---------- the others ---------- */

const part = (id: string, name: string, way: string, at: number, since: number, engine: Engine, doing: string): LaneInput => going(id, way, at, since, engine, doing, { name, title: name });
const PAY = shop("pay", { name: "Оплата частинами", title: "Оплата частинами від трьох банків", icon: "credit-card", color: "violet" }, [
  part("deal", "Договір", "pcr", 1, 72, "codex", "Пише запит"), part("plan", "Графік", "pcr", 1, 48, "claude", "Рахує дати"), part("desk", "Каса", "cr", 0, 35, "codex", "Додає кнопку"),
  part("no", "Відмова", "pd", 1, 26, "claude", "Добирає слова"), part("bank", "Банк", "pcr", 2, 22, "codex", "Читає код"), part("bonus", "Бонуси", "pcr", 1, 17, "claude", "Виправляє суму"),
  part("mail", "Лист", "pcr", 2, 9, "codex", "Звіряє дати"), part("match", "Звірка", "pcr", 0, 6, "claude", "Складає план"),
  { id: "sms", name: "СМС", title: "СМС", way: "cr", paused: 190, runs: [{ of: "c", from: 240, to: null }] },
]);
const TOLD: Shop[] = [
  PAY,
  one("pause", "Пауза передплати", "calendar-off", "teal", going("pause", "pcrm", 1, 65, "codex", "Пише кнопку «На паузу»")),
  one("stock", "Троянди закінчуються", "flower-2", "coral", going("stock", "pcr", 1, 52, "claude", "Рахує залишок")),
  WEDDING,
  one("wishes", "Список бажань", "gift", "lime", going("wishes", "pcr", 2, 8, "codex", "Відкриває чужий список", { frames: ["gifts"] })),
  one("review", "Відгук із фото", "star", "amber", going("review", "pcrt", 3, 4, "claude", "Надсилає пробний відгук", { frames: ["stars"] })),
  one("loyal", "Знижка своїм", "badge-percent", "slate", going("loyal", "pcrm", 1, 31, "claude", "Рахує третю покупку")),
  one("search", "Розумний пошук", "search", "sky", going("search", "pcrm", 2, 12, "codex", "Пробує описки")),
  one("flaky", "Тести падають", "flask-conical", "slate", going("flaky", "s", 0, 82, "codex", "Шукає причину")),
  one("night", "Нічна звірка", "moon", "violet", going("night", "pcr", 1, 58, "claude", "Прискорює звірку")),
  one("photos", "Повільні фото", "image", "sky", going("photos", "cr", 0, 44, "codex", "Стискає фото")),
  one("backup", "Резервна копія", "archive-restore", "teal", going("backup", "t", 0, 33, "claude", "Відновлює замовлення")),
  one("spam", "Листи у спамі", "mail-warning", "coral", going("spam", "cr", 1, 27, "claude", "Перевіряє підпис")),
  one("tablet", "Планшет на касі", "tablet", "lime", going("tablet", "pcr", 1, 19, "codex", "Прибирає зайвий пароль")),
  one("links", "Старі адреси", "link-2", "amber", going("links", "cr", 1, 14, "codex", "Обходить 214 адрес")),
  COLOUR,
  HOURS,
  shop("date", { name: "Дата доставки", title: "Дата доставки над кнопкою", icon: "calendar-days", color: "sky" }, [{ id: "date-lane", title: "Дата доставки над кнопкою", way: "pcr", spent: true, runs: [
    { of: "p", from: 300, to: 280 }, { of: "c", from: 279, to: 230, frames: ["tomorrow"] },
    { of: "r", from: 229, to: 210, back: ["P1 — Дата не враховує вихідні."] }, { of: "fix", from: 209, to: 160 }, { of: "r", from: 159, to: 130, back: ["P1 — Свята теж рахуються робочими."] }, { of: "fix", from: 129, to: 70 }, { of: "r", from: 69, to: 40, back: ["P1 — Нічне замовлення обіцяє сьогодні."] },
  ] }]),
  shop("banner", { name: "Кнопка «У\u00a0кошик»", title: "Кнопка «У кошик» на рекламі", icon: "smartphone", color: "coral", status: "blocked", hold: { kind: "external", note: "Немає доступу до реклами", since: at(9 * DAY), by: "agent" } }),
  shop("invoice", { name: "Рахунок компанії", title: "Рахунок для компанії", icon: "receipt-text", color: "amber", status: "blocked", made: DAY }),
  ...([["pickup", "Самовивіз", "store", "lime", 17], ["courier", "Де кур’єр", "map-pin", "coral", 8], ["sold", "Продано", "shopping-basket", "slate", 5], ["letter", "Текст листівки", "pen-line", "pink", 3]] as const)
    .map(([id, name, icon, color, days]) => shop(id, { name, title: name, icon, color, status: "blocked", hold: { kind: "task", note: "Чекає на іншу задачу", since: at(days * DAY), by: "agent" } })),
  ...([["voice", "Голос у листівці", "mic", "violet", 52], ["month", "Звіт за місяць", "chart-column", "teal", 38], ["dark", "Темна тема", "moon-star", "slate", 31], ["vases", "Розділ ваз", "amphora", "coral", 24], ["jobs", "Вакансії", "briefcase", "amber", 19],
    ["english", "Англійська", "languages", "sky", 13], ["compare", "Два поруч", "scale", "pink", 9], ["card", "Ваучер", "ticket", "lime", 5], ["map", "Мапа магазинів", "map", "violet", 4]] as const)
    .map(([id, name, icon, color, days]) => shop(id, { name, title: name, icon, color, status: "inbox", made: days * DAY })),
  ...([["four", "Чотири букети", "layout-grid", "pink", ["four"]], ["receipt", "Один чек", "mail-check", "teal", ["receipt"]], ["price", "Стара ціна", "tag", "amber", undefined]] as const)
    .map(([id, name, icon, color, frames]) => shop(id, { name, title: name, icon, color, status: "done" }, [{ id, title: name, way: "c", merged: 200, runs: [{ of: "c", from: 260, to: 201, ...(frames ? { frames: [...frames] } : {}) }] }])),
  CALL,
];
/** A one-letter word and a number keep with the next word and a dash with the one before it, as the screen sets every text it is given. */
export const SHOPS = JSON.parse(JSON.stringify(TOLD).replace(/(?<=[\s"«(])([уівзйаоУІВЗЙАО]) /g, "$1\u00a0").replace(/ ([—–]) /g, "\u00a0$1 ").replace(/(?<=\d) (?=[а-яіїє₴])/g, "\u00a0")) as Shop[];
