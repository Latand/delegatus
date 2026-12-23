/*
 * The opened card's scenes, invented and awkward on purpose:
 *
 *   parts    three pipelines (one on its fourth stage with two stages run
 *            twice, one paused on a second try, one finished) and two
 *            conversations outside them, one of them working: 16 in all
 *   receipt  nine conversations and no pipeline, two working, over three days
 *   night    two pipelines working side by side, for the closed card
 *
 * Every field is one the product records today: a stage attempt has its stage,
 * number, model, start, end, conversation and one result line
 * (`TimelineAttempt`, `PipelineStageAttempt.report.result`), a conversation
 * outside a pipeline has its title, role, model, first and last turn.
 */

import { TASKS, type Doing, type Say, type Stage, type Task } from "../prototype/data";
import { LOCALE, count, say, text } from "../prototype/say";

export type TalkState = "run" | "pause" | "done" | "back" | "fail";

export interface Talk {
  id: string;
  /** Its pipeline, or null for a conversation outside one. */
  lane: string | null;
  role: Say;
  model: string;
  engine: "claude" | "codex";
  state: TalkState;
  /** Which run of the same stage this is, when it is not the first. */
  round?: number;
  /** On what, in a few words. */
  about: Say;
  /** What it left behind; for one at work, what it does now. */
  result: Say;
  /** Minutes since today's midnight; yesterday is negative. */
  from: number;
  to: number | null;
}

export interface Lane {
  id: string;
  name: Say;
  /** One word for it where a row has no room for the name. */
  short: Say;
  /** The lane as the chosen chain draws it: its stages, where it stands and the line there. */
  chain: Task;
  /** The lane's state in one line, for its heading. */
  now: Say;
  /** Stages it has not reached. */
  ahead: string[];
}

export interface Work { lanes: Lane[]; talks: Talk[] }

const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5-6";
const ASTRA = "gpt-6.3-astra";
const TERRA = "gpt-6.1-terra";

const DAY = 1440;
/** 16:05, the moment every frame is drawn at. */
export const NOW = 16 * 60 + 5;
const at = (clock: string, day = 0) => { const [h, m] = clock.split(":").map(Number); return day * DAY + h! * 60 + m!; };

const engineOf = (model: string) => model.startsWith("gpt") ? "codex" as const : "claude" as const;
const talk = (id: string, lane: string | null, role: Say | string, model: string, state: TalkState, from: number, to: number | null, about: Say, result: Say, round?: number): Talk =>
  ({ id, lane, role: typeof role === "string" ? [role, role] : role, model, engine: engineOf(model), state, from, to, about, result, round });

const RESEARCHER: Say = ["Дослідник", "Researcher"];
const HELPER: Say = ["Помічник", "Assistant"];

const stages = (...row: Array<[string, string, Stage["state"]]>): Stage[] => row.map(([name, model, state]) => ({ name, model, engine: engineOf(model), state }));
const lane = (id: string, name: Say, short: Say, doing: Doing, now: Say, line: Say, row: Stage[], ahead: string[], dot: Say[], percent?: number): Lane => ({
  id, name, short, now, ahead,
  chain: { id, column: "work", title: name, doing, state: line, chain: line, lead: line, next: ["", ""], dot, stages: row, percent },
});

/* ── Three pipelines and two conversations ─────────────────────────────── */

const PARTS: Work = {
  lanes: [
    lane("plan", ["Графік платежів у рахунку", "Payment schedule on the invoice"], ["Платежі", "Payments"], "run",
      ["Працює на Build", "Working on Build"],
      ["Працює 1 год 19 хв, рахує дати й суми", "Working for 1 h 19 min on dates and amounts"],
      stages(["Plan", OPUS, "done"], ["Design", SONNET, "done"], ["Critic", ASTRA, "done"], ["Build", OPUS, "run"], ["Review", ASTRA, "todo"], ["Verify", TERRA, "todo"]),
      ["Review", "Verify"],
      [["Build працює 1 год 19 хв", "Build working, 1 h 19 min"], ["Четвертий етап із шести", "Fourth stage of six"]], 60),
    lane("refund", ["Повернення покупки, взятої частинами", "Refund of a purchase paid in parts"], ["Повернення", "Refund"], "pause",
      ["На паузі на Build з 14:02", "Paused at Build since 14:02"],
      ["Зупинено на Build, доки не вийде графік платежів", "Stopped at Build until the payment schedule ships"],
      stages(["Plan", SONNET, "done"], ["Build", OPUS, "pause"], ["Review", ASTRA, "todo"], ["Merge", SONNET, "todo"]),
      ["Review", "Merge"],
      [["На паузі 2 год 3 хв", "Paused for 2 h 3 min"], ["Поставив оркестратор", "By the orchestrator"]], 45),
    lane("banks", ["Підключення двох банків", "Connecting the two banks"], ["Банки", "Banks"], "done",
      ["Злито о 12:43 у PR #421", "Merged at 12:43 in PR #421"],
      ["Злито о 12:43 у PR #421", "Merged at 12:43 in PR #421"],
      stages(["Plan", SONNET, "done"], ["Build", OPUS, "done"], ["Review", ASTRA, "done"], ["Merge", SONNET, "done"]),
      [], [["Злито о 12:43", "Merged at 12:43"], ["PR #421", "PR #421"]]),
  ],
  talks: [
    talk("plan-plan", "plan", "Plan", OPUS, "done", at("13:20"), at("13:29"), ["Як рахувати залишок боргу", "How to count what is still owed"], ["Кожен платіж округлюється вгору, різниця йде в останній", "Each payment rounds up, the last one takes the difference"]),
    talk("plan-design", "plan", "Design", SONNET, "done", at("13:32"), at("14:03"), ["Таблиця платежів на касі", "The payment table on the till"], ["Шість платежів без прокручування", "Six payments fit without scrolling"]),
    talk("plan-critic", "plan", "Critic", ASTRA, "back", at("14:05"), at("14:12"), ["Чи читається таблиця", "Whether the table reads well"], ["Повернув у Design: дати зливаються із сумами", "Sent back to Design: dates run into amounts"]),
    talk("plan-design-2", "plan", "Design", SONNET, "done", at("14:14"), at("14:36"), ["Дати окремою колонкою", "Dates in a column of their own"], ["Дати й суми розведено, прострочений платіж підписано", "Dates and amounts apart, an overdue payment has its label"], 2),
    talk("plan-critic-2", "plan", "Critic", ASTRA, "done", at("14:38"), at("14:43"), ["Таблиця після змін", "The table after the changes"], ["Прийнято без зауважень", "Accepted with no notes"], 2),
    talk("plan-build", "plan", "Build", OPUS, "run", at("14:46"), null, ["Дати й суми в рахунку", "Dates and amounts on the invoice"], ["Переносить платіж із вихідного на понеділок", "Moving a weekend payment to Monday"]),
    talk("refund-plan", "refund", "Plan", SONNET, "done", at("12:10"), at("12:21"), ["Хто повертає гроші: каса чи банк", "Who returns the money, the till or the bank"], ["Сплачене повертає каса, решту списує банк", "The till returns what was paid, the bank cancels the rest"]),
    talk("refund-build", "refund", "Build", OPUS, "done", at("12:24"), at("13:12"), ["Повернення всієї покупки", "Refund of the whole purchase"], ["Уся сума повертається одним чеком", "The full amount comes back on one receipt"]),
    talk("refund-review", "refund", "Review", ASTRA, "back", at("13:14"), at("13:26"), ["Чи сходяться суми після повернення", "Whether the sums add up after a refund"], ["Повернув у Build: борг не меншає", "Sent back to Build: the debt stays the same"]),
    talk("refund-build-2", "refund", "Build", OPUS, "pause", at("13:28"), at("14:02"), ["Повернення частини покупки", "Refund of part of the purchase"], ["Зупинено, доки не вийде графік платежів", "Stopped until the payment schedule ships"], 2),
    talk("banks-plan", "banks", "Plan", SONNET, "done", at("11:20"), at("11:28"), ["Що спільного в запитах двох банків", "What the two banks' requests share"], ["Запит один, різняться лише підписи", "One request, only the signatures differ"]),
    talk("banks-build", "banks", "Build", OPUS, "done", at("11:30"), at("12:22"), ["Запит на розстрочку в обидва банки", "Ask both banks for instalments"], ["Обидва банки відповідають за 2\u00a0с", "Both banks answer within 2\u00a0s"]),
    talk("banks-review", "banks", "Review", ASTRA, "done", at("12:24"), at("12:38"), ["Підписи та повторні запити", "Signatures and repeated requests"], ["Прийнято, повтор не створює другої угоди", "Accepted, a repeat makes no second contract"]),
    talk("banks-merge", "banks", "Merge", SONNET, "done", at("12:40"), at("12:43"), ["PR #421 у головну гілку", "PR #421 into the main branch"], ["Усі перевірки пройдено", "All checks passed"]),
    talk("terms", null, RESEARCHER, TERRA, "done", at("11:05"), at("11:28"), ["Умови розстрочки у двох банках", "Instalment terms of the two banks"], ["Другий банк бере комісію з магазину", "The second bank charges the shop"]),
    talk("texts", null, HELPER, SONNET, "run", at("15:48"), null, ["Тексти для касира", "Texts for the cashier"], ["Пише підказку про перший платіж", "Writing the hint about the first payment"]),
  ],
};

/* ── Nine conversations over three days ────────────────────────────────── */

const RECEIPT: Work = {
  lanes: [],
  talks: [
    talk("journal", null, HELPER, SONNET, "run", at("15:52"), null, ["Журнал принтера за грудень", "The printer log for December"], ["Звіряє журнал із чеками, пройшов 260\u00a0з\u00a0410", "Matching the log to receipts, 260\u00a0of\u00a0410 done"]),
    talk("repeat", null, RESEARCHER, ASTRA, "run", at("15:31"), null, ["Подвійний друк на тестовій касі", "The double print on a test till"], ["Повторює збій із затримкою відповіді 3\u00a0с", "Repeating the fault with a 3\u00a0s answer delay"]),
    talk("driver", null, RESEARCHER, ASTRA, "done", at("10:12"), at("10:53"), ["Що змінила нова версія драйвера", "What the new driver version changed"], ["Драйвер друкує знову, якщо відповідь іде понад 2\u00a0с", "The driver prints again when an answer takes over 2\u00a0s"]),
    talk("delay", null, HELPER, SONNET, "done", at("9:20"), at("9:38"), ["Як швидко відповідає принтер", "How fast the printer answers"], ["У третьому магазині в годину пік до 3,1\u00a0с", "Up to 3.1\u00a0s in shop three at rush hour"]),
    talk("till", null, HELPER, OPUS, "done", at("16:40", -1), at("17:52", -1), ["Чи винна сама програма каси", "Whether the till program is at fault"], ["Ні, програма шле рівно один запит", "No, the program sends exactly one request"]),
    talk("network", null, RESEARCHER, TERRA, "fail", at("14:05", -1), at("14:32", -1), ["Мережа трьох магазинів", "The network of the three shops"], ["Не завершено: немає доступу до роутера", "Not finished: no access to the router"]),
    talk("count", null, RESEARCHER, TERRA, "done", at("11:30", -1), at("11:39", -1), ["Скільки чеків надруковано двічі", "How many receipts were printed twice"], ["41 за грудень, усі в третьому магазині", "41 in December, all in shop three"]),
    talk("cashiers", null, HELPER, SONNET, "done", at("17:10", -2), at("17:16", -2), ["Коли це помічають касири", "When the cashiers notice it"], ["Коли в черзі понад п’ять людей", "When more than five people stand in line"]),
    talk("first", null, HELPER, SONNET, "done", at("16:48", -2), at("17:03", -2), ["Перший огляд скарги", "A first look at the complaint"], ["Повтор є в журналі, отже друкує принтер", "The repeat is in the log, so the printer does it"]),
  ],
};

/* ── Two pipelines at work side by side ────────────────────────────────── */

const NIGHT: Work = {
  lanes: [
    lane("collect", ["Збір виторгу з кас", "Collecting revenue from the tills"], ["Збір", "Collecting"], "run",
      ["Працює на Build", "Working on Build"],
      ["Працює 26 хв, читає каси без зв’язку", "Working for 26 min on tills that are offline"],
      stages(["Plan", OPUS, "done"], ["Build", OPUS, "run"], ["Review", ASTRA, "todo"], ["Verify", TERRA, "todo"]),
      ["Review", "Verify"], [["Build працює 26 хв", "Build working, 26 min"], ["Другий етап із чотирьох", "Second stage of four"]], 40),
    lane("page", ["Сторінка звіту", "The report page"], ["Сторінка", "Page"], "run",
      ["Працює на Critic", "Working on Critic"],
      ["Працює 3 хв, перевіряє графік виторгу", "Working for 3 min on the revenue chart"],
      stages(["Design", SONNET, "done"], ["Critic", ASTRA, "run"], ["Build", OPUS, "todo"]),
      ["Build"], [["Critic працює 3 хв", "Critic working, 3 min"], ["Другий етап із трьох", "Second stage of three"]], 30),
  ],
  talks: [
    talk("collect-plan", "collect", "Plan", OPUS, "done", at("15:24"), at("15:37"), ["Звідки брати виторг", "Where to take revenue from"], ["Із закритих змін, а не з чеків", "From closed shifts, not from receipts"]),
    talk("collect-build", "collect", "Build", OPUS, "run", at("15:39"), null, ["Збір із шести кас", "Collecting from six tills"], ["Читає каси без зв’язку", "Reading the tills that are offline"]),
    talk("page-design", "page", "Design", SONNET, "done", at("15:26"), at("15:58"), ["Звіт на одному екрані", "The report on one screen"], ["Графік угорі, магазини під ним", "The chart on top, the shops under it"]),
    talk("page-critic", "page", "Critic", ASTRA, "run", at("16:02"), null, ["Чи зрозумілий графік", "Whether the chart is clear"], ["Перевіряє підписи магазинів", "Checking the shop labels"]),
  ],
};

export const WORK: Record<string, Work> = { parts: PARTS, receipt: RECEIPT, night: NIGHT };

const tokens = (model: string, n: number, usd: number | null) => ({ engine: engineOf(model), model, tokens: n, usd });

const PARTS_TASK: Task = {
  id: "parts", column: "work", doing: "run", percent: 60,
  title: ["Оплата частинами на касі та на сайті: угоди з двома банками, графік платежів і повернення", "Pay in parts at the till and online: contracts with two banks, a payment schedule and refunds"],
  state: PARTS.lanes[0]!.now, lead: PARTS.lanes[0]!.now, next: ["", ""], dot: [],
  stages: PARTS.lanes[0]!.chain.stages, routine: 21,
  summary: {
    head: ["Обидва банки вже приймають оплату частинами", "Both banks already accept payment in parts"],
    text: ["Покупець обирає від двох до шести платежів, банк відповідає за дві секунди. У рахунку ще немає дат і сум.", "The buyer picks two to six payments and the bank answers in two seconds. The invoice has no dates or amounts yet."],
    left: ["графік у рахунку, потім повернення частини покупки.", "the schedule on the invoice, then a refund of part of a purchase."],
  },
  news: [{ at: "12:51", text: ["Перша справжня угода на 4 платежі пройшла в тестовому магазині.", "The first real contract for 4 payments went through in the test shop."] }],
  images: ["invoice", "webhook"],
  spent: [tokens(OPUS, 1_900_000, 6.61), tokens(SONNET, 640_000, 0.96), tokens(ASTRA, 510_000, 0.95), tokens(TERRA, 80_000, null)],
};

const RECEIPT_TASK: Task = {
  id: "receipt", column: "work", doing: "run", percent: 70,
  title: ["Чому каса в третьому магазині друкує той самий чек двічі", "Why the till in shop three prints the same receipt twice"],
  state: ["Працюють 2 агенти", "2 agents at work"], lead: ["Працюють 2 агенти", "2 agents at work"], next: ["", ""], dot: [],
  summary: {
    head: ["Чек повторює драйвер принтера, не каса", "The printer driver repeats the receipt, not the till"],
    text: ["Якщо принтер мовчить довше ніж дві секунди, драйвер друкує ще раз. Так буває лише в годину пік.", "When the printer stays silent for over two seconds, the driver prints again. It happens only at rush hour."],
    left: ["підтвердити на тестовій касі й обрати, що змінити.", "confirm it on a test till and choose what to change."],
  },
  spent: [tokens(OPUS, 210_000, 0.73), tokens(SONNET, 380_000, 0.57), tokens(ASTRA, 420_000, 0.78), tokens(TERRA, 150_000, null)],
};

const NIGHT_TASK: Task = {
  id: "night", column: "work", doing: "run", percent: 35,
  title: ["Нічний звіт про виторг усіх магазинів", "A nightly revenue report for every shop"],
  state: NIGHT.lanes[0]!.now, lead: NIGHT.lanes[0]!.now, next: ["", ""], dot: [], stages: NIGHT.lanes[0]!.chain.stages, routine: 3,
  spent: [tokens(OPUS, 330_000, 1.15), tokens(SONNET, 120_000, 0.18), tokens(ASTRA, 40_000, 0.08)],
};

/** The task a frame is about stands first; two single-pipeline cards of the chosen board stay under the three. */
const first = new URLSearchParams(location.search).get("first");
const SCENES = [PARTS_TASK, RECEIPT_TASK, NIGHT_TASK];
TASKS.work = [...SCENES.filter((task) => task.id === first), ...SCENES.filter((task) => task.id !== first), ...TASKS.work.filter((task) => ["webhook", "zeros"].includes(task.id))];

/* ── Reading it ────────────────────────────────────────────────────────── */

export const roleOf = (entry: Talk) => say(entry.role);
/** «спроба 2»: the same stage, run again. */
export const roundOf = (entry: Talk) => entry.round ? text(`спроба ${entry.round}`, `try ${entry.round}`) : "";
export const newestFirst = (talks: Talk[]) => [...talks].sort((a, b) => b.from - a.from || (a.id < b.id ? -1 : 1));
export const oldestFirst = (talks: Talk[]) => [...talks].sort((a, b) => a.from - b.from || (a.id < b.id ? -1 : 1));
export const atWork = (talks: Talk[]) => talks.filter((entry) => entry.state === "run");

export const dayOf = (minute: number) => Math.floor(minute / DAY);
export const clock = (minute: number) => { const m = ((minute % DAY) + DAY) % DAY; return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`; };
const DAYS: Record<number, Say> = { 0: ["Сьогодні", "Today"], [-1]: ["Учора", "Yesterday"], [-2]: ["19 грудня", "19 December"] };
export const dayName = (day: number) => say(DAYS[day]!);

const NBSP = "\u00a0";
export function length(minutes: number): string {
  const h = Math.floor(minutes / 60), m = minutes % 60;
  const [hour, minute] = LOCALE === "uk" ? ["год", "хв"] : ["h", "min"];
  return [h ? `${h}${NBSP}${hour}` : "", m || !h ? `${m}${NBSP}${minute}` : ""].filter(Boolean).join(NBSP);
}
export const lasted = (entry: Talk) => (entry.to ?? NOW) - entry.from;
/** «34 хв», or «вже 34 хв» while it goes on. */
export const lengthOf = (entry: Talk) => entry.to === null ? text(`вже${NBSP}${length(lasted(entry))}`, `${length(lasted(entry))}${NBSP}so${NBSP}far`) : length(lasted(entry));

export const STATE_WORDS: Record<TalkState, Say> = {
  run: ["працює", "working"], pause: ["на паузі", "paused"], done: ["завершено", "finished"], back: ["повернуто на доробку", "sent back"], fail: ["не завершено", "not finished"],
};
export const lanesOf = (n: number) => count(n, ["конвеєр", "конвеєри", "конвеєрів"], ["pipeline", "pipelines"]);
