/*
 * Every word the two shows draw, in uk and en (design §5.3, §6.2, table 3.4).
 * Words the product already has are read from its own tables through `t()`:
 * the role names, Board, Tick, the board's columns, «Needs you», «Reports»,
 * the recommended pill, the two switches and the answered record. The rest
 * live here until the build lane moves them into src/lib/i18n. Ukrainian
 * strings join each one-letter word to the next word, and each dash to the
 * word before it, with a no-break space (design §9.6).
 */

import { translate, type Locale } from "@/lib/i18n";

export type Show = "a" | "b";

const LOCAL = {
  en: {
    "a.title": "How the orchestrator works",
    "b.title": "How Legatus works",
    "b.open": "How Legatus works",
    "a.1": "You write a request; the orchestrator makes it into tasks.",
    "a.2": "The orchestrator asks you, or Legatus if you allow it.",
    "a.3": "One agent works on the task in its own copy of the code.",
    "a.4": "Another agent tests it like a shopper until it passes.",
    "a.5": "The tick sees a report is due and wakes the orchestrator.",
    "a.6": "You get the report and decide when to merge.",
    "a.7": "From request to report.",
    "a.1.sr": "You write to the orchestrator: Add search to the store. It splits the request into two tasks on the board: Search field, in Inbox, and Search in the catalog, in progress.",
    "a.2.sr": "The work needs a decision: search only product names, or descriptions too? The orchestrator asks you in Needs you, with a recommended answer, and you choose Names only. If you allow it, Legatus answers such questions for you; How Legatus works explains it.",
    "a.3.sr": "A builder takes the task and adds search in a separate copy of the code, on a branch of its own.",
    "a.4.sr": "A reviewer tries the search like a shopper: it types Lamp with a capital L and finds nothing. The builder fixes the search, a new reviewer types the same word, and the lamp shows up. The task goes back to the board, reviewed.",
    "a.5.sr": "The review passed, and no report has gone out yet. The tick checks the project from time to time; it sees that a report is due and wakes the orchestrator.",
    "a.6.sr": "The orchestrator sends you a report: search is ready, review and checks passed, with a link to the pull request. You decide when to merge it; with Merge when the review passes switched on, Delegatus merges it after green checks.",
    "a.7.sr": "The whole path: you send a request to the orchestrator; it puts tasks on the board; a builder builds and a reviewer checks until it passes; the tick wakes the orchestrator when something is due; Legatus answers questions for you if you allow it; the orchestrator reports back to you.",
    "b.1": "While you're away, a question waits and the work stands.",
    "b.2": "Legatus: a helper for all your projects, off by default.",
    "b.3": "Switched on, it answers based on your past choices.",
    "b.4": "The work goes on; the orchestrator knows Legatus answered.",
    "b.5": "Your answer comes first; switch Legatus off any time.",
    "b.1.sr": "At night the orchestrator asks you something. You are away, the question waits in Needs you for hours, and that task stands still.",
    "b.2.sr": "Legatus is one agent for the orchestrators of all your projects. You start it on its own screen in the sidebar. The switch Legatus answers forms lets it answer for you; it is off by default.",
    "b.3.sr": "With the switch on, Legatus answers a question that waited for you. It draws on rules learned from your earlier answers, and otherwise takes the recommended option. A form only you can answer, such as a choice between designs, keeps waiting for you.",
    "b.4.sr": "The task runs again. The answer stays as a record in the decisions column, and the orchestrator receives it as Legatus's decision.",
    "b.5.sr": "The task asks a new question, and you answer it first: it stays yours, and Legatus leaves it. You can switch Legatus off at any time, and every form waits for you again.",
    you: "You",
    request: "Request",
    report: "Report",
    ask: "Add search to the store",
    field: "Search field",
    task: "Search in the catalog",
    asks: "The orchestrator asks",
    question: "Search only product names, or descriptions too?",
    names: "Names only",
    both: "Names and descriptions",
    branch: "search branch",
    catalog: "Catalog",
    find: "Find a product",
    lamp: "Lamp",
    none: "✕ No results",
    found: "✓ 1 product",
    fix: "fix",
    fresh: "new",
    passed: "✓ Review passed",
    owed: "⏱ No report yet",
    sent: "✓ Report sent",
    ready: "Search is ready",
    checks: "✓ Review and checks passed",
    canAnswer: "You can answer",
    allProjects: "For all your projects",
    previous: "Previous choice",
    previousValue: "Search product names",
    answer: "✓ Names only",
    answerYes: "✓ Yes",
    prices: "Show prices in the results?",
    yes: "Yes",
    no: "No",
    slideshow: "slide show",
    slide: "slide",
    of: "{n} of {total}",
    back: "Previous slide",
    next: "Next slide",
    again: "Play again",
    pause: "Pause",
    play: "Play",
    goto: "Slide {n}",
    question1: "Question 1 · option 2: the stage follows the theme",
  },
  uk: {
    "a.title": "Як працює оркестратор",
    "b.title": "Як працює Легат",
    "b.open": "Як працює Легат",
    "a.1": "Ви пишете запит, а оркестратор розкладає його на задачі.",
    "a.2": "Оркестратор питає вас або, з вашого дозволу, Легата.",
    "a.3": "Один агент робить задачу в окремій копії коду.",
    "a.4": "Інший агент перевіряє, як покупець, доки все не запрацює.",
    "a.5": "Тікер бачить, що час звітувати, і будить оркестратора.",
    "a.6": "Ви отримуєте звіт і самі вирішуєте, коли мерджити.",
    "a.7": "Від запиту до звіту.",
    "a.1.sr": "Ви пишете оркестратору: «Додай пошук у магазині». Він розкладає запит на дві задачі на дошці: «Поле пошуку» у «Вхідних» і «Пошук у каталозі» в роботі.",
    "a.2.sr": "Роботі потрібне рішення: шукати лише в назвах товарів чи й в описах? Оркестратор питає вас у «Потрібні ви» з рекомендованою відповіддю, і ви обираєте «У назвах». З вашого дозволу на такі питання відповідає Легат; про це розповідає «Як працює Легат».",
    "a.3.sr": "Розробник бере задачу й додає пошук в окремій копії коду, на власній гілці.",
    "a.4.sr": "Рев'юер перевіряє пошук як покупець: вводить «Лампа» з великої літери й нічого не знаходить. Розробник виправляє пошук, новий рев'юер вводить те саме слово, і лампа знаходиться. Задача повертається на дошку перевіреною.",
    "a.5.sr": "Рев'ю пройдено, а звіту ще немає. Тікер час від часу перевіряє проєкт: бачить, що час звітувати, і будить оркестратора.",
    "a.6.sr": "Оркестратор надсилає вам звіт: пошук готовий, рев'ю й перевірки пройдено, є посилання на пул-реквест. Коли мерджити, вирішуєте ви; якщо увімкнено «Мерджити, коли ревʼю пройдено», Delegatus мерджить сам після зелених перевірок.",
    "a.7.sr": "Увесь шлях: ви надсилаєте запит оркестратору; він ставить задачі на дошку; розробник робить, а рев'юер перевіряє, доки все не запрацює; тікер будить оркестратора, коли щось треба зробити; з вашого дозволу на питання відповідає Легат; оркестратор звітує вам.",
    "b.1": "Поки вас немає, питання чекає, і робота стоїть.",
    "b.2": "Легат — помічник для всіх ваших проєктів, типово вимкнений.",
    "b.3": "Увімкнений, він відповідає, спираючись на ваші рішення.",
    "b.4": "Робота йде далі; оркестратор знає, що відповів Легат.",
    "b.5": "Ваша відповідь перша, а Легата можна будь-коли вимкнути.",
    "b.1.sr": "Уночі оркестратор вас про щось питає. Вас немає, питання годинами чекає в «Потрібні ви», і задача стоїть.",
    "b.2.sr": "Легат — один агент для оркестраторів усіх ваших проєктів. Його запускають на власному екрані в бічній панелі. Перемикач «Легат відповідає на форми» дозволяє йому відповідати за вас; типово він вимкнений.",
    "b.3.sr": "Коли перемикач увімкнено, Легат відповідає на питання, яке чекало на вас. Він спирається на правила з ваших попередніх відповідей, а без них бере рекомендований варіант. Форма, на яку можете відповісти лише ви, наприклад вибір між макетами, чекає на вас.",
    "b.4.sr": "Задача знову працює. Відповідь лишається записом у колонці рішень, а оркестратор отримує її як рішення Легата.",
    "b.5.sr": "Задача ставить нове питання, і ви відповідаєте першими: воно лишається вашим, Легат його не чіпає. Легата можна вимкнути будь-коли, і тоді кожна форма знову чекає на вас.",
    you: "Ви",
    request: "Запит",
    report: "Звіт",
    ask: "Додай пошук у магазині",
    field: "Поле пошуку",
    task: "Пошук у каталозі",
    asks: "Запитання від оркестратора",
    question: "Де шукати товар?",
    names: "У назвах",
    both: "У назвах і описах",
    branch: "гілка search",
    catalog: "Каталог",
    find: "Знайти товар",
    lamp: "Лампа",
    none: "✕ Немає результатів",
    found: "✓ 1 товар",
    fix: "виправити",
    fresh: "новий",
    passed: "✓ Ревʼю пройдено",
    owed: "⏱ Звіту ще немає",
    sent: "✓ Звіт надіслано",
    ready: "Пошук готовий",
    checks: "✓ Рев'ю та перевірки пройдено",
    canAnswer: "Можете відповісти",
    allProjects: "Для всіх ваших проєктів",
    previous: "Попередній вибір",
    previousValue: "Шукати в назвах",
    answer: "✓ У назвах",
    answerYes: "✓ Так",
    prices: "Показувати ціни в результатах?",
    yes: "Так",
    no: "Ні",
    slideshow: "показ слайдів",
    slide: "слайд",
    of: "{n} з {total}",
    back: "Попередній слайд",
    next: "Наступний слайд",
    again: "Показати знову",
    pause: "Пауза",
    play: "Відтворити",
    goto: "Слайд {n}",
    question1: "Питання 1 · варіант 2: сцена за темою",
  },
} as const;

export type WordKey = keyof (typeof LOCAL)["en"];

/** Ukrainian: no line ends on a one-letter word or on a dash (design §9.6). */
export function joinShortWords(text: string): string {
  const join = (value: string) => value.replace(/(^|[\s«(])([уівйзаоУІВЙЗАО])[ \t\n]+/g, "$1$2 ");
  /* Twice: a match takes the space before the next one-letter word ("чи й в описах"). */
  return join(join(text)).replace(/[ \t\n]+—/g, " —");
}

export function words(lang: Locale) {
  const uk = lang === "uk";
  const table = LOCAL[uk ? "uk" : "en"];
  const fix = (text: string) => (uk ? joinShortWords(text) : text);
  const w = (key: WordKey, vars: Record<string, string | number> = {}) =>
    fix(String(table[key]).replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? "")));
  /* Words the product already has (table 3.4). */
  const t = (key: string, vars?: Record<string, string | number>) => fix(translate(lang, key as never, vars));
  return {
    w,
    t,
    role: (role: "orchestrator" | "builder" | "reviewer") => t(`onboarding.agents.role.${role}`),
    legatus: t("legatus.title"),
    board: t("mobile2.menu.board"),
    tick: t("seatTick.line", { summary: "" }).replace(/[:\s]+$/, ""),
    column: (status: "inbox" | "assigned") => t(`kanban.status.${status}`),
    needsYou: (count?: number) => (count ? t("decisions.waiting", { count }) : t("decisions.tab")),
    reports: t("reportLog.title"),
    recommended: t("proto.q.recommended"),
    legatusSwitch: t("settings.legatus.label"),
    mergeSwitch: t("projectSettings.mergeOnReview"),
    answered: (time: string) => t("decisions.answeredAt", { time }),
    hoursAgo: (n: number) => t("time.agoHour", { n }),
    /* The card's line for a task that waits on your answer (cardState.you.plain). */
    waitingYou: t("cardState.you.plain"),
    lang,
  };
}

export type Words = ReturnType<typeof words>;

export const SLIDES: Record<Show, number> = { a: 7, b: 5 };
