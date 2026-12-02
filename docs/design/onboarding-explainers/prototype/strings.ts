/*
 * Every word the two shows draw, in uk and en (README.md §4–§5 of the design).
 * Words the product already has are read from its own tables through `t()`
 * (role names, board columns, «Needs you», «Reports», the recommended pill,
 * the Legatus switch); the rest live here until the build lane moves them
 * into src/lib/i18n.
 */

import { translate, type Locale } from "@/lib/i18n";

export type Show = "a" | "b";

const LOCAL = {
  en: {
    "a.title": "How the orchestrator works",
    "b.title": "How Legatus works",
    "b.open": "How Legatus works",
    "a.1": "You write to the orchestrator, like to a colleague.",
    "a.2": "Your request becomes a task on the board.",
    "a.3": "One agent builds, another reviews, until it passes.",
    "a.4": "Agents ask the orchestrator; it asks you only when it must.",
    "a.5": "Review passed: you merge, or Delegatus does if you allow it.",
    "a.6": "The orchestrator deploys only when you ask.",
    "a.7": "You follow it all on the board and in the reports.",
    "a.1.sr": "You send the orchestrator a message: add a delete command to todo.py.",
    "a.2.sr": "The orchestrator turns the message into a task card in the Inbox column.",
    "a.3.sr": "A builder does the work. A reviewer rejects it once, the builder fixes it, and a new reviewer passes it.",
    "a.4.sr": "An agent's question goes to the orchestrator, which answers it. A question only you can decide becomes a form in Needs you with a recommended option.",
    "a.5.sr": "The passed work becomes a pull request. You merge it, or, with Merge when the review passes switched on, Delegatus merges it once checks are green.",
    "a.6.sr": "When you ask for a deploy, the orchestrator sends a deployer to release main.",
    "a.7.sr": "The card is in Done, and the orchestrator's Reports tab lists what happened.",
    "b.1": "While you're away, a form waits and the work stops.",
    "b.2": "Legatus: one switch for the whole install, off by default.",
    "b.3": "Switched on, Legatus answers the forms you didn't get to.",
    "b.4": "Every answer goes to a log, signed by Legatus.",
    "b.5": "Your word is final: change an answer or switch Legatus off.",
    "b.1.sr": "At night an orchestrator asks you something. The form waits in Needs you for hours, and that task stands still.",
    "b.2.sr": "Legatus is one agent above every orchestrator on this install. One switch turns it on; it starts off.",
    "b.3.sr": "With the switch on, Legatus answers a question form you left waiting, usually with its recommended option, and the work goes on. A form only you can answer keeps waiting for you.",
    "b.4.sr": "Each answer Legatus gave is a row in Answered for you, with its time, project and choice.",
    "b.5.sr": "A form you answer first is yours: Legatus leaves it. You can change any answer Legatus gave, and switch Legatus off at any time.",
    you: "You",
    request: "Add a delete command",
    card: "Delete command",
    fix: "fix",
    merge: "Merge",
    deploy: "Deploy",
    server: "server",
    "report.1": "Task started",
    "report.2": "Merged #12",
    "report.3": "Deployed",
    install: "This install",
    onlyYou: "Only you",
    change: "Change",
    log: "Answered for you",
    question: "Keep a soft delete?",
    question2: "Ask before deleting?",
    question3: "Archive old notes?",
    on: "on",
    off: "off",
    yes: "Yes",
    no: "No",
    review: "Variant review",
    slideshow: "slide show",
    slide: "slide",
    of: "{n} of {total}",
    back: "Previous slide",
    next: "Next slide",
    again: "Play again",
    pause: "Pause",
    play: "Play",
    goto: "Slide {n}",
    variant: "Variant {n}",
    variantName: { 1: "the map", 2: "scene by scene" },
  },
  uk: {
    "a.title": "Як працює оркестратор",
    "b.title": "Як працює Легат",
    "b.open": "Як працює Легат",
    "a.1": "Ви пишете оркестратору, як колезі.",
    "a.2": "Запит стає задачею на дошці.",
    "a.3": "Один агент розробляє, інший перевіряє, доки не пройде.",
    "a.4": "Агенти питають оркестратора; він вас — лише коли мусить.",
    "a.5": "Після рев'ю мерджите ви або, з вашого дозволу, Delegatus.",
    "a.6": "Оркестратор розгортає лише тоді, коли ви попросите.",
    "a.7": "Усе це видно на дошці та у звітах.",
    "a.1.sr": "Ви надсилаєте оркестратору повідомлення: додай команду видалення в todo.py.",
    "a.2.sr": "Оркестратор робить із повідомлення картку задачі в колонці «Вхідні».",
    "a.3.sr": "Розробник робить роботу. Рев'юер раз її повертає, розробник виправляє, і новий рев'юер її приймає.",
    "a.4.sr": "Питання агента йде до оркестратора, і той відповідає. Питання, яке можете вирішити лише ви, стає формою в «Потрібні ви» з рекомендованим варіантом.",
    "a.5.sr": "Прийнята робота стає пул-реквестом. Ви мерджите його або, коли увімкнено «Мерджити, коли ревʼю пройдено», Delegatus мерджить його після зелених перевірок.",
    "a.6.sr": "Коли ви просите розгорнути, оркестратор доручає деплоєру випустити main.",
    "a.7.sr": "Картка в колонці «Готові», а вкладка «Звіти» оркестратора каже, що сталося.",
    "b.1": "Поки вас немає, форма чекає, і робота стоїть.",
    "b.2": "Легат: один перемикач на всю інсталяцію, типово вимкнений.",
    "b.3": "Увімкнений Легат відповідає на форми, до яких ви не дійшли.",
    "b.4": "Кожна відповідь іде в журнал із підписом Легата.",
    "b.5": "Останнє слово за вами: змініть відповідь чи вимкніть Легата.",
    "b.1.sr": "Уночі оркестратор вас про щось питає. Форма годинами чекає в «Потрібні ви», і задача стоїть.",
    "b.2.sr": "Легат — один агент над усіма оркестраторами цієї інсталяції. Його вмикає один перемикач; спершу він вимкнений.",
    "b.3.sr": "Коли перемикач увімкнено, Легат відповідає на форму, що чекала на вас, зазвичай рекомендованим варіантом, і робота йде далі. Форма, на яку можете відповісти лише ви, чекає на вас.",
    "b.4.sr": "Кожна відповідь Легата — рядок у «Відповіли за вас» із часом, проєктом і вибором.",
    "b.5.sr": "Форму, на яку ви відповіли першим, Легат не чіпає. Будь-яку відповідь Легата можна змінити, а Легата — вимкнути будь-коли.",
    you: "Ви",
    request: "Додай команду видалення",
    card: "Команда видалення",
    fix: "виправити",
    merge: "Змерджити",
    deploy: "Розгорни",
    server: "сервер",
    "report.1": "Задачу почато",
    "report.2": "Змерджено #12",
    "report.3": "Розгорнуто",
    install: "Ця інсталяція",
    onlyYou: "Лише ви",
    change: "Змінити",
    log: "Відповіли за вас",
    question: "Лишити м'яке видалення?",
    question2: "Питати перед видаленням?",
    question3: "Архівувати старі нотатки?",
    on: "увімкнено",
    off: "вимкнено",
    yes: "Так",
    no: "Ні",
    review: "Огляд варіантів",
    slideshow: "показ слайдів",
    slide: "слайд",
    of: "{n} з {total}",
    back: "Попередній слайд",
    next: "Наступний слайд",
    again: "Показати знову",
    pause: "Пауза",
    play: "Відтворити",
    goto: "Слайд {n}",
    variant: "Варіант {n}",
    variantName: { 1: "схема, що складається", 2: "сцена за сценою" },
  },
} as const;

type Words = (typeof LOCAL)["en"];
export type WordKey = { [K in keyof Words]: Words[K] extends string ? K : never }[keyof Words];

export function words(lang: Locale) {
  const table = LOCAL[lang === "uk" ? "uk" : "en"];
  const w = (key: WordKey, vars: Record<string, string | number> = {}) =>
    String(table[key]).replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? ""));
  /* Words the product already has. */
  const t = (key: Parameters<typeof translate>[1]) => translate(lang, key);
  return {
    w,
    t,
    variantName: (n: 1 | 2) => table.variantName[n],
    role: (role: "orchestrator" | "builder" | "reviewer" | "deployer" | "legatus") => t(`onboarding.agents.role.${role}` as never),
    column: (status: "inbox" | "assigned" | "blocked" | "done") => t(`kanban.status.${status}` as never),
    needsYou: t("decisions.tab" as never),
    reports: t("reportLog.title" as never),
    recommended: t("proto.q.recommended" as never),
    legatusSwitch: t("settings.legatus.label" as never),
  };
}

export type Words_ = ReturnType<typeof words>;

export const SLIDES: Record<Show, number> = { a: 7, b: 5 };
