/*
 * One invented project for all three variants. The awkward cases are here on
 * purpose: titles that take two and three lines in Ukrainian, a lane of seven
 * stages, lanes that wait for five different reasons, a column of fourteen
 * cards and an empty one. Every text is a [uk, en] pair.
 */

export type Say = readonly [uk: string, en: string];
export type ColumnId = "inbox" | "work" | "waiting" | "done";
/** What the task is doing, which is also the tone of its dot. */
export type Doing = "ask" | "run" | "publish" | "queue" | "pause" | "fail" | "fix" | "idle" | "done";
export type StageState = "done" | "run" | "ask" | "pause" | "fix" | "todo";
export type SceneId = "invoice" | "retry" | "webhook" | "report" | "label" | "tills";

export interface Stage {
  name: string;
  engine: "claude" | "codex";
  model: string;
  state: StageState;
  /** One line on how the stage ended, for the opened card. */
  result?: Say;
  took?: Say;
}

/** What stands between two stages: the lane is not inside either of them. */
export interface Between { after: number; name: Say }

export interface News { at: string; text: Say; images?: SceneId[]; cause?: Say; act?: Say }

export interface Spent { engine: "claude" | "codex"; model: string; tokens: number; usd: number | null }

export interface Task {
  id: string;
  column: ColumnId;
  title: Say;
  doing: Doing;
  /** The agents' own estimate, 0 to 100. */
  percent?: number;
  /** One short sentence: what is going on. */
  state: Say;
  /** Variant 1: what the line adds under a chain place that already names the state. */
  chain?: Say;
  /** Variant 2: the state and its reason, then what happens next. */
  lead: Say;
  next: Say;
  /** The dot's popover, three short lines at most. */
  dot: Say[];
  question?: Say;
  stages?: Stage[];
  between?: Between;
  news?: News[];
  /** The card changed since the operator last looked at the board. */
  fresh?: boolean;
  images?: SceneId[];
  talks?: number;
  spent?: Spent[];
  summary?: { head: Say; text: Say; left: Say };
  routine?: number;
}

const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5-6";
const ASTRA = "gpt-6.3-astra";
const TERRA = "gpt-6.1-terra";

const stage = (name: string, model: string, state: StageState, result?: Say, took?: Say): Stage =>
  ({ name, model, engine: model.startsWith("gpt") ? "codex" : "claude", state, result, took });

const spent = (model: string, tokens: number, usd: number | null): Spent =>
  ({ engine: model.startsWith("gpt") ? "codex" : "claude", model, tokens, usd });

const WORK: Task[] = [
  {
    id: "signature", column: "work", doing: "ask", percent: 45, fresh: true,
    title: ["Перевірка підпису вхідних запитів від платіжного сервісу, щоб чужий запит не міг закрити рахунок", "Check the signature on incoming payment requests so a forged one cannot close an invoice"],
    state: ["Потрібна ваша відповідь: відхиляти запити без підпису одразу чи місяць лише записувати їх?", "Needs your answer: reject unsigned requests now, or only log them for a month?"],
    lead: ["Потрібна ваша відповідь", "Needs your answer"],
    question: ["Відхиляти запити без підпису одразу чи перший місяць лише записувати їх у журнал?", "Reject unsigned requests right away, or only log them for the first month?"],
    next: ["Build чекає 8 хв і після відповіді допише перевірку.", "Build has waited 8 min and finishes the check after your answer."],
    dot: [["Чекає на вас 8 хв", "Waiting for you, 8 min"], ["Питання поставив Build", "Asked by Build"], ["Зроблено приблизно 45 %", "About 45% done"]],
    stages: [
      stage("Plan", OPUS, "done", ["Підпис перевіряється до розбору тіла запиту", "The signature is checked before the body is parsed"], ["6 хв", "6 min"]),
      stage("Build", OPUS, "ask"),
      stage("Review", ASTRA, "todo"),
    ],
    news: [{ at: "15:57", text: ["Старий модуль складу шле 40 запитів без підпису на день.", "The old warehouse module sends 40 unsigned requests a day."] }],
    talks: 3,
    spent: [spent(OPUS, 610_000, 2.12), spent(ASTRA, 90_000, 0.17)],
    summary: {
      head: ["Чужий запит уже не закриє рахунок", "A forged request can no longer close an invoice"],
      text: ["Підпис перевіряється до того, як система читає суму. Старий модуль складу підпису не ставить, тому потрібне ваше рішення.", "The signature is checked before the amount is read. The old warehouse module sends none, so the choice is yours."],
      left: ["ваша відповідь, потім Review.", "your answer, then Review."],
    },
    routine: 9,
  },
  {
    id: "webhook", column: "work", doing: "run", percent: 60, fresh: true,
    title: ["Оплата рахунків через webhook із повторною спробою після збою банку та захистом від подвійного списання", "Invoice payment by webhook with a retry after a bank failure and protection from double charging"],
    state: ["Працює 14 хв, пише повтор після збою банку", "Working for 14 min on the retry after a bank failure"],
    lead: ["Build працює 14 хв", "Build has worked for 14 min"],
    next: ["Пише повторну спробу після збою банку.", "It is writing the retry after a bank failure."],
    dot: [["Build працює 14 хв", "Build working, 14 min"], ["Зроблено приблизно 60 %", "About 60% done"], ["Попереду Review, Fix, Verify", "Review, Fix, Verify ahead"]],
    stages: [
      stage("Plan", OPUS, "done", ["Три спроби за годину, потім ручна черга", "Three tries within an hour, then a manual queue"], ["7 хв", "7 min"]),
      stage("Design", SONNET, "done", ["Обрано екран із таймером наступної спроби", "Chose the screen with a timer to the next try"], ["18 хв", "18 min"]),
      stage("Critic", ASTRA, "done", ["Два зауваження до кнопки, обидва закрито", "Two notes on the button, both closed"], ["5 хв", "5 min"]),
      stage("Build", OPUS, "run"),
      stage("Review", ASTRA, "todo"),
      stage("Fix", SONNET, "todo"),
      stage("Verify", TERRA, "todo"),
    ],
    news: [
      { at: "16:03", text: ["Подвійне списання закрито: банк надіслав той самий платіж двічі, рахунок закрився один раз.", "Double charging is closed: the bank sent the same payment twice and the invoice closed once."] },
      { at: "15:51", text: ["Critic прийняв екран повтору. Клієнт бачить, коли буде наступна спроба.", "Critic accepted the retry screen. The client sees when the next try comes."], images: ["retry", "webhook", "invoice"] },
      { at: "15:32", text: ["Design зупинявся: у макеті не було стану без інтернету.", "Design stopped once: the mock-up had no offline state."], cause: ["Стан додано, етап пройдено з другої спроби.", "The state was added and the stage passed on the second try."] },
      { at: "15:14", text: ["План: три спроби за годину, далі рахунок іде в ручну чергу.", "The plan: three tries within an hour, then the invoice goes to a manual queue."] },
    ],
    images: ["retry", "webhook", "invoice"],
    talks: 6,
    spent: [spent(OPUS, 820_000, 2.84), spent(SONNET, 280_000, 0.42), spent(ASTRA, 240_000, 0.45), spent(TERRA, 60_000, null)],
    summary: {
      head: ["Рахунок закривається сам, щойно банк підтвердив оплату", "The invoice closes itself once the bank confirms"],
      text: ["Якщо банк не відповів, система пробує ще тричі протягом години. Той самий платіж двічі не зараховується.", "If the bank does not answer, the system tries three more times within an hour. The same payment is never counted twice."],
      left: ["повтор після збою, Review і перевірка на телефоні.", "the retry itself, Review and a check on a phone."],
    },
    routine: 12,
  },
  {
    id: "report", column: "work", doing: "publish", percent: 80, fresh: true,
    title: ["Експорт квартального звіту в PDF", "Quarterly report export to PDF"],
    state: ["Публікується 1 хв, гілка йде в PR #418", "Publishing for 1 min, the branch goes to PR #418"],
    chain: ["1 хв, гілка йде в PR #418", "1 min, the branch goes to PR #418"],
    lead: ["Build завершено, публікується 1 хв", "Build is done, publishing for 1 min"],
    next: ["Гілка йде в PR #418.", "The branch goes to PR #418."],
    dot: [["Публікується 1 хв", "Publishing, 1 min"], ["Build завершено", "Build is done"], ["Далі Review", "Review is next"]],
    stages: [
      stage("Plan", SONNET, "done", ["Одна сторінка на місяць, підсумок наприкінці", "One page a month, the total at the end"], ["4 хв", "4 min"]),
      stage("Build", OPUS, "done", ["Дванадцять сторінок збираються за 3 с", "Twelve pages are built in 3 s"], ["31 хв", "31 min"]),
      stage("Review", ASTRA, "todo"),
    ],
    between: { after: 1, name: ["Публікація", "Publishing"] },
    news: [{ at: "16:02", text: ["Звіт на 12 сторінок збирається за 3 секунди, графіки в друці чіткі.", "The 12-page report is built in 3 seconds and the charts print sharp."] }],
    images: ["report"],
    talks: 4,
    spent: [spent(SONNET, 120_000, 0.18), spent(OPUS, 560_000, 1.93)],
    routine: 7,
  },
  {
    id: "parser", column: "work", doing: "queue", percent: 70,
    title: ["Оновити парсер накладних для двосторонніх сканів", "Update the receipt parser for two-sided scans"],
    state: ["Третя в черзі CPU, чекати до 12 хв", "Third in the CPU queue, up to 12 min to wait"],
    chain: ["Третя, чекати до 12 хв", "Third in line, up to 12 min to wait"],
    lead: ["Чекає черги CPU: третя, до 12 хв", "Waiting for CPU: third in line, up to 12 min"],
    next: ["Build завершено, тести підуть у свою чергу.", "Build is done and tests start when its turn comes."],
    dot: [["Третя в черзі CPU", "Third in the CPU queue"], ["Чекати до 12 хв", "Up to 12 min to wait"], ["Build завершено", "Build is done"]],
    stages: [
      stage("Build", SONNET, "done", ["Зворотний бік скану більше не губиться", "The back of a scan is no longer lost"], ["22 хв", "22 min"]),
      stage("Review", OPUS, "todo"),
    ],
    between: { after: 0, name: ["Черга CPU", "CPU queue"] },
    news: [{ at: "15:58", text: ["Зворотний бік скану більше не губиться: 48 із 48 накладних прочитано повністю.", "The back of a scan is no longer lost: 48 of 48 receipts were read in full."] }],
    talks: 2,
    spent: [spent(SONNET, 340_000, 0.51)],
    routine: 5,
  },
  {
    id: "overdue", column: "work", doing: "fail", percent: 55, fresh: true,
    title: ["Підсвітити прострочені рахунки в списку", "Highlight overdue invoices in the list"],
    state: ["Перевірка типів не пройшла: 2 помилки. Оркестратор повертає роботу на Build", "The type check failed with 2 errors. The orchestrator is sending it back to Build"],
    chain: ["2 помилки, оркестратор повертає роботу на Build", "2 errors, the orchestrator is sending it back to Build"],
    lead: ["Перевірка типів не пройшла: 2 помилки", "The type check failed: 2 errors"],
    next: ["Оркестратор повертає роботу на Build. Від вас нічого не потрібно.", "The orchestrator is sending it back to Build. Nothing is needed from you."],
    dot: [["Не пройшла перевірка типів", "The type check failed"], ["2 помилки після Build", "2 errors after Build"], ["Далі діє оркестратор", "The orchestrator acts next"]],
    stages: [
      stage("Build", SONNET, "done", ["Прострочені рахунки стоять першими", "Overdue invoices come first"], ["16 хв", "16 min"]),
      stage("Review", ASTRA, "todo"),
    ],
    between: { after: 0, name: ["Перевірка типів", "Type check"] },
    news: [{ at: "15:56", text: ["Прострочені рахунки вже стоять першими, але перевірка знайшла дві помилки в сортуванні.", "Overdue invoices already come first, but the check found two errors in the sorting."], act: ["Повторити Build", "Retry Build"] }],
    talks: 2,
    spent: [spent(SONNET, 210_000, 0.32), spent(ASTRA, 40_000, 0.08)],
    routine: 4,
  },
  {
    id: "clients", column: "work", doing: "pause", percent: 35,
    title: ["Перенести довідник клієнтів без зупинки кас", "Move the client directory without stopping the tills"],
    state: ["Оркестратор поставив на паузу, доки не вийде webhook", "Paused by the orchestrator until the webhook ships"],
    chain: ["Зупинив оркестратор посеред Build, доки не вийде webhook", "Stopped by the orchestrator midway through Build until the webhook ships"],
    lead: ["Пауза від оркестратора, доки не вийде webhook", "Paused by the orchestrator until the webhook ships"],
    next: ["Зроблене збережено. Build продовжить із цього ж місця.", "The work so far is saved. Build goes on from the same place."],
    dot: [["На паузі 40 хв", "Paused for 40 min"], ["Поставив оркестратор", "By the orchestrator"], ["Зупинено на Build", "Stopped at Build"]],
    stages: [
      stage("Plan", OPUS, "done", ["Переносимо вночі, магазин за магазином", "Moved at night, one shop at a time"], ["9 хв", "9 min"]),
      stage("Build", SONNET, "pause"),
      stage("Review", ASTRA, "todo"),
    ],
    news: [{ at: "15:25", text: ["Перші два магазини перенесено, каси працювали без перерви.", "The first two shops are moved and the tills kept working."] }],
    images: ["tills"],
    talks: 4,
    spent: [spent(OPUS, 150_000, 0.52), spent(SONNET, 270_000, 0.41)],
    routine: 6,
  },
  {
    id: "print", column: "work", doing: "fix", percent: 90,
    title: ["Темна тема для друкованих форм", "Dark theme for the printed forms"],
    state: ["Оркестратор лагодить конфлікт у PR #409", "The orchestrator is fixing a conflict in PR #409"],
    lead: ["Оркестратор лагодить конфлікт у PR #409", "The orchestrator is fixing a conflict in PR #409"],
    next: ["Від вас нічого не потрібно.", "Nothing is needed from you."],
    dot: [["Оркестратор лагодить 6 хв", "Being fixed for 6 min"], ["Конфлікт у PR #409", "A conflict in PR #409"], ["Зупинено на Merge", "Stopped at Merge"]],
    stages: [
      stage("Build", SONNET, "done", ["Форми друкуються чорним на білому з обох тем", "Forms print black on white from both themes"], ["24 хв", "24 min"]),
      stage("Review", OPUS, "done", ["Прийнято без зауважень", "Accepted with no notes"], ["8 хв", "8 min"]),
      stage("Merge", SONNET, "fix"),
    ],
    news: [{ at: "15:20", text: ["Review прийнято без зауважень: форми друкуються чорним на білому з обох тем.", "Review passed with no notes: forms print black on white from both themes."] }],
    talks: 5,
    spent: [spent(SONNET, 310_000, 0.47), spent(OPUS, 95_000, 0.33)],
    routine: 8,
  },
  {
    id: "zeros", column: "work", doing: "run",
    title: ["Чому пошук губить нулі на початку номера накладної", "Why search drops the leading zeros of a receipt number"],
    state: ["Агент працює 4 хв, перевіряє індекс пошуку", "An agent has worked for 4 min on the search index"],
    lead: ["Агент працює 4 хв", "An agent has worked for 4 min"],
    next: ["Перевіряє індекс пошуку. Далі буде короткий висновок.", "It is checking the search index. A short answer comes next."],
    dot: [["Агент працює 4 хв", "Agent working, 4 min"], ["Конвеєра немає", "No pipeline"]],
    news: [{ at: "15:18", text: ["Нулі зникають під час запису в індекс, у базі номер цілий.", "The zeros go missing on the way into the index; the database keeps them."] }],
    talks: 1,
    spent: [spent(ASTRA, 70_000, 0.13)],
    routine: 2,
  },
];

const idle = (id: string, title: Say, extra: Partial<Task> = {}): Task => ({
  id, column: "inbox", doing: "idle", title,
  state: ["Ще не починали", "Not started yet"], lead: ["Ще не починали", "Not started yet"], next: ["", ""],
  dot: [["Ще не починали", "Not started yet"]], ...extra,
});

const INBOX: Task[] = [
  idle("reminder", ["Нагадування клієнту за три дні до оплати з посиланням на рахунок", "Remind the client three days before payment with a link to the invoice"], {
    state: ["Конвеєр готовий, почне оркестратор", "The pipeline is ready, the orchestrator starts it"],
    chain: ["Конвеєр готовий, почне оркестратор", "The pipeline is ready, the orchestrator starts it"],
    lead: ["Конвеєр готовий", "The pipeline is ready"], next: ["Почне оркестратор.", "The orchestrator starts it."],
    dot: [["Ще не починали", "Not started yet"], ["Першим піде Plan", "Plan goes first"]],
    stages: [stage("Plan", OPUS, "todo"), stage("Build", SONNET, "todo"), stage("Review", ASTRA, "todo")],
  }),
  idle("labels", ["Друк етикеток 58 мм для складу", "Print 58 mm labels for the warehouse"], { images: ["label"], fresh: true }),
  idle("handbook", ["Звести довідку касира в одну сторінку", "Fit the cashier's guide on one page"], {
    state: ["Ще не починали, строк був 18 грудня", "Not started yet, was due on 18 December"],
    lead: ["Ще не починали", "Not started yet"], next: ["Строк був 18 грудня.", "It was due on 18 December."],
    dot: [["Ще не починали", "Not started yet"], ["Строк був 18 грудня", "Was due on 18 December"]],
  }),
  idle("letters", ["Листи про борг англійською", "Debt letters in English"]),
  idle("rounding", ["Перевірити округлення копійок у знижках для гуртових замовлень понад сто позицій", "Check how pennies are rounded in discounts on wholesale orders of over a hundred lines"]),
];

const done = (id: string, title: Say, pr: number, when: Say, names: string[], tokens: number, usd: number, outcome: Say, extra: Partial<Task> = {}): Task => ({
  id, column: "done", doing: "done", title,
  state: [`Злито в PR #${pr} ${when[0]}`, `Merged in PR #${pr} ${when[1]}`],
  lead: [`Злито в PR #${pr} ${when[0]}`, `Merged in PR #${pr} ${when[1]}`], next: outcome,
  dot: [[`Злито ${when[0]}`, `Merged ${when[1]}`], [`PR #${pr}`, `PR #${pr}`]],
  stages: names.map((name, index) => stage(name, index % 2 ? OPUS : SONNET, "done")),
  news: [{ at: "", text: outcome }],
  talks: names.length, spent: [spent(names.length > 3 ? OPUS : SONNET, tokens, usd)], ...extra,
});

const TODAY: Say = ["сьогодні", "today"];
const YESTERDAY: Say = ["учора", "yesterday"];

const DONE: Task[] = [
  done("receipt-mail", ["Чек на пошту одразу після оплати", "Email the receipt right after payment"], 406, TODAY, ["Plan", "Build", "Review"], 420_000, 0.63, ["Чек приходить за кілька секунд після оплати.", "The receipt arrives seconds after payment."], { fresh: true }),
  done("currency", ["Курс валют із банку раз на годину", "Exchange rates from the bank every hour"], 403, TODAY, ["Build", "Review"], 260_000, 0.39, ["Курс оновлюється щогодини, старий видно в історії.", "Rates refresh hourly and the old ones stay in the history."]),
  done("roles", ["Окремі права для бухгалтера та касира", "Separate rights for the accountant and the cashier"], 401, YESTERDAY, ["Plan", "Build", "Review", "Verify"], 910_000, 3.14, ["Касир більше не бачить загальний виторг.", "The cashier no longer sees total revenue."]),
  done("filters", ["Зберігати фільтри списку рахунків між сеансами", "Keep the invoice list filters between sessions"], 398, YESTERDAY, ["Build", "Review"], 180_000, 0.27, ["Список відкривається з тими ж фільтрами.", "The list opens with the same filters."]),
  done("logo", ["Логотип клієнта на рахунку", "The client's logo on the invoice"], 396, YESTERDAY, ["Build", "Review"], 150_000, 0.23, ["Логотип стоїть у шапці рахунку.", "The logo is in the invoice header."], { images: ["invoice"] }),
  done("stock", ["Залишки складу поруч із ціною", "Stock next to the price"], 392, ["19 груд.", "on 19 Dec"], ["Plan", "Build", "Review"], 370_000, 0.56, ["Залишок видно до додавання в рахунок.", "Stock shows before a line is added."]),
  done("vat", ["Номер платника ПДВ у шапці", "The VAT number in the header"], 389, ["19 груд.", "on 19 Dec"], ["Build", "Review"], 120_000, 0.18, ["Номер друкується на всіх формах.", "The number prints on every form."]),
  done("backup", ["Нічна копія бази з перевіркою відновлення", "Nightly backup with a restore check"], 385, ["18 груд.", "on 18 Dec"], ["Plan", "Build", "Review"], 440_000, 0.66, ["Копію щоночі відновлюють для перевірки.", "Each night the copy is restored as a check."]),
  done("undo", ["Скасувати видалення рахунку", "Undo deleting an invoice"], 382, ["18 груд.", "on 18 Dec"], ["Build", "Review"], 140_000, 0.21, ["Рахунок можна повернути протягом доби.", "An invoice can be restored within a day."]),
  done("csv", ["Імпорт клієнтів із таблиці", "Import clients from a spreadsheet"], 377, ["17 груд.", "on 17 Dec"], ["Plan", "Build", "Review"], 390_000, 0.59, ["Повтори об’єднуються за телефоном.", "Duplicates are joined by phone."]),
  done("shift", ["Звіт касової зміни", "The till shift report"], 371, ["16 груд.", "on 16 Dec"], ["Build", "Review"], 230_000, 0.35, ["Зміна закривається з одним звітом.", "A shift closes with one report."]),
  done("search", ["Пошук рахунку за сумою", "Find an invoice by amount"], 366, ["15 груд.", "on 15 Dec"], ["Build", "Review"], 160_000, 0.24, ["Сума знаходиться з копійками і без.", "Amounts match with or without cents."]),
  done("lock", ["Закрити зміну без інтернету", "Close a shift offline"], 360, ["14 груд.", "on 14 Dec"], ["Plan", "Build", "Review"], 520_000, 0.78, ["Дані надсилаються після відновлення зв’язку.", "Data is sent once the connection returns."]),
  done("tips", ["Чайові окремим рядком", "Tips on a line of their own"], 355, ["12 груд.", "on 12 Dec"], ["Build", "Review"], 110_000, 0.17, ["Чайові не входять у виторг.", "Tips are kept out of revenue."]),
];

export const COLUMN_NAMES: Record<ColumnId, Say> = {
  inbox: ["Вхідні", "Inbox"], work: ["У роботі", "In progress"], waiting: ["Очікують", "Waiting"], done: ["Готові", "Done"],
};
export const COLUMN_ORDER: ColumnId[] = ["inbox", "work", "waiting", "done"];
/* The order every variant keeps: a real question first, then what moved last. */
export const TASKS: Record<ColumnId, Task[]> = { inbox: INBOX, work: WORK, waiting: [], done: DONE };
export const ALL: Task[] = [...INBOX, ...WORK, ...DONE];

/** The stage the lane stands at: the one in work, else the one it has just left, else the first. */
export function standsAt(task: Task): number {
  const stages = task.stages ?? [];
  if (task.between) return task.between.after;
  const now = stages.findIndex((entry) => entry.state !== "done" && entry.state !== "todo");
  if (now >= 0) return now;
  const last = stages.map((entry) => entry.state).lastIndexOf("done");
  return last < 0 ? 0 : last;
}

export interface Link { name: Say; stage?: Stage; at: "past" | "here" | "ahead" }

/** What stands in the chain in place of a stage, because no stage works there now. */
const HALTS: Partial<Record<Doing, Say>> = { pause: ["На паузі", "Paused"], idle: ["Ще не починали", "Not started"] };

/** The lane's places in order. A lane that is paused, not begun or between two stages stands at a place of its own, so no stage there reads as working. */
export function links(task: Task): Link[] {
  const here = standsAt(task);
  const halt = HALTS[task.doing];
  const passed = task.between ? here + 1 : here;
  const row: Link[] = (task.stages ?? []).map((stage, index) => ({
    name: [stage.name, stage.name], stage, at: index < passed ? "past" : index === here && !halt && !task.between ? "here" : "ahead",
  }));
  const place = task.between?.name ?? halt;
  if (place && row.length) row.splice(passed, 0, { name: place, at: "here" });
  return row;
}
