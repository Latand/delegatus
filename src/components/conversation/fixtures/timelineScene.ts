import type { Step } from "@/components/feed/__fixtures__/engineRecords";

/* One invented conversation about a receipts app, told the same way by both
   engines: `conversationWindowEvidence.fixture.tsx?case=timeline`. */

type Lang = "en" | "uk";

const TEXT = {
  en: {
    ask: "The totals in the receipts are off again. Here is what I see on the phone and on the desktop. Find out why and fix it, please.",
    look: "I'll compare how the total is counted on both screens first.",
    long: [
      "The phone shows 184.20 and the desktop 184.19, so the two screens do not count the same way. The phone adds the lines it has on screen, and the desktop reads the total the server saved with the receipt. A cent of difference points at rounding rather than at a missing line: a missing line would be off by its whole price.",
      "There are three places that round. The line itself rounds when a discount is applied. The tax is rounded per line on the phone, and once for the whole receipt on the server. The saved total is rounded a third time when it is written, which does nothing if the earlier values already have two digits, but hides a half-cent if they do not.",
      "If I round on the phone the way the server does, old receipts keep the total the customer paid, and that is what matters: a receipt must not change after it was printed. If I change the server instead, every saved receipt would need to be counted again, and the ones already sent to the tax office would no longer match.",
      "Before I touch it I want to see a receipt with a discount and two tax rates, because that is where the two ways differ most. The test for the totals only has one rate, which is why nobody noticed. I'll write that case first, watch it fail, and only then move the rounding.",
    ].join("\n\n"),
    answer: [
      "The two screens round the tax at different moments. The phone rounds **every line**, the server rounds **once per receipt**.",
      "",
      "| Receipt | Phone | Desktop | Difference |",
      "| --- | --- | --- | --- |",
      "| Two tax rates | 184.20 | 184.19 | 0.01 |",
      "| One rate, discount | 63.05 | 63.05 | none |",
      "| No discount | 12.00 | 12.00 | none |",
      "",
      "Half-cents by receipt size, last week:",
      "",
      "```",
      "1–3 lines   ██ 4",
      "4–9 lines   ███████ 14",
      "10+ lines   ███████████████ 31",
      "```",
      "",
      "I'll round once, in `src/receipts/total.ts`, and keep the saved receipts as they are.",
    ].join("\n"),
    review: "Review the rounding change",
    note: "The saved receipts must keep their totals",
    short: "Reading the case the test never had.",
    next: "Good. Do the same for refunds, they use the same total.",
    refund: "Refunds count the total from the same lines with a minus sign, so the same helper fits. I need to see where the sign is applied.",
    done: "Refunds use the same rounding now. All 48 receipt tests pass, and the two screens agree on every saved receipt.",
    fail: "error: expected 184.19, received 184.20",
  },
  uk: {
    ask: "Підсумки в чеках знову розходяться. Ось що я бачу на телефоні й на комп'ютері. Знайди причину й виправ, будь ласка.",
    look: "Спершу порівняю, як підсумок рахує кожен екран.",
    long: [
      "Телефон показує 184,20, а комп'ютер 184,19, тож екрани рахують по-різному. Телефон додає рядки, які має на екрані, а комп'ютер читає підсумок, збережений сервером разом із чеком. Різниця в копійку вказує на округлення, а не на загублений рядок: без рядка підсумок відрізнявся б на всю його ціну.",
      "Округлень три. Рядок округлюється, коли до нього застосовано знижку. Податок на телефоні округлюється в кожному рядку, а на сервері один раз для всього чека. Збережений підсумок округлюється втретє під час запису: це нічого не змінює, якщо попередні значення вже мають два знаки, але ховає пів копійки, якщо не мають.",
      "Якщо телефон округлюватиме так, як сервер, старі чеки збережуть суму, яку заплатив покупець, а це головне: чек не може змінитися після друку. Якщо змінити сервер, довелося б перерахувати всі збережені чеки, і ті, що вже надіслані податковій, перестали б збігатися.",
      "Перш ніж щось чіпати, хочу побачити чек зі знижкою і двома ставками податку, бо саме там ці два способи розходяться найбільше. Перевірка підсумків має лише одну ставку, тому цього ніхто не помітив. Спершу напишу такий випадок, побачу, що він падає, і лише тоді перенесу округлення.",
    ].join("\n\n"),
    answer: [
      "Екрани округлюють податок у різний момент. Телефон округлює **кожен рядок**, сервер **один раз на чек**.",
      "",
      "| Чек | Телефон | Комп'ютер | Різниця |",
      "| --- | --- | --- | --- |",
      "| Дві ставки податку | 184,20 | 184,19 | 0,01 |",
      "| Одна ставка, знижка | 63,05 | 63,05 | немає |",
      "| Без знижки | 12,00 | 12,00 | немає |",
      "",
      "Пів копійки за розміром чека, минулий тиждень:",
      "",
      "```",
      "1–3 рядки   ██ 4",
      "4–9 рядків  ███████ 14",
      "10+ рядків  ███████████████ 31",
      "```",
      "",
      "Округлюватиму один раз, у `src/receipts/total.ts`, а збережені чеки лишу як є.",
    ].join("\n"),
    review: "Перевірити зміну округлення",
    note: "Збережені чеки мають зберегти свої підсумки",
    short: "Читаю випадок, якого в перевірці ніколи не було.",
    next: "Добре. Зроби те саме для повернень, вони беруть той самий підсумок.",
    refund: "Повернення рахують підсумок із тих самих рядків зі знаком мінус, тож підійде та сама функція. Треба побачити, де ставиться знак.",
    done: "Повернення тепер округлюються так само. Усі 48 перевірок чеків проходять, і обидва екрани показують однаковий підсумок для кожного збереженого чека.",
    fail: "error: expected 184.19, received 184.20",
  },
} as const;

export const REVIEWER = "conversation_receipts_reviewer";

/** `work`: the agent is in the middle of its second turn. `done`: it finished. */
export function timelineSteps(lang: Lang, scene: "work" | "done", pictures: readonly string[]): Step[] {
  const text = TEXT[lang];
  const first: Step[] = [
    { ask: text.ask, pictures },
    { say: text.look },
    { id: "r1", read: "/workspace/demo/src/receipts/total.ts", out: "export const total = (lines) => lines.reduce(sum, 0);" },
    { id: "r2", read: "/workspace/demo/src/receipts/tax.ts", out: "export const tax = (line) => round(line.price * line.rate);" },
    { id: "s1", run: "rg -n round src/receipts", out: "src/receipts/tax.ts:4\nsrc/receipts/total.ts:9" },
    { think: text.long },
    { say: text.answer },
    { id: "t1", run: "bun test src/receipts/total.test.ts", out: `1 fail\n${text.fail}`, failed: true, ms: 6200 },
    { id: "e1", run: "sed -i 's/round(line)/line/' src/receipts/tax.ts", out: "" },
    { id: "t2", run: "bun test src/receipts", out: "48 pass", ms: 11_400 },
    { id: "spawn", mcp: "spawn_agent", args: { role: "reviewer", engine: "codex", prompt: text.review, title: text.review }, result: { conversationId: REVIEWER } },
    { id: "send", mcp: "send_message", args: { conversationId: REVIEWER, text: text.note }, result: { conversationId: REVIEWER, status: "delivered" } },
    { say: text.short },
    { ask: text.next },
    { think: text.refund },
  ];
  const calls: Step[] = [
    { id: "r3", read: "/workspace/demo/src/refunds/refund.ts", out: "export const refund = (receipt) => -total(receipt.lines);" },
    { id: "s2", run: "rg -n \"total\\(\" src/refunds", out: "src/refunds/refund.ts:1" },
  ];
  return scene === "work"
    ? [...first, ...calls, { id: "t3", run: "bun test src/refunds src/receipts --coverage", out: null }]
    : [...first, ...calls, { id: "t3", run: "bun test src/refunds src/receipts --coverage", out: "48 pass", ms: 14_000 }, { say: text.done }];
}

const PEOPLE = {
  en: {
    short: "Check the totals again.", seen: "This is what I see.",
    long: "The receipts from last week still show the old totals on the phone, while the desktop already shows the corrected ones. I opened three of them side by side, and the difference is always one cent, always on receipts with two tax rates. Please look at whether the phone keeps a saved copy of the total and never asks for it again. If it does, clear that copy once after the update and leave everything else as it is, because people are using the app right now and nobody should have to sign in again or lose a receipt that has not been sent yet.",
    lines: "Before you publish:\n- run the receipt tests\n- open one old receipt\n- write down what changed",
    count: "2 receipts",
    nobody: "The old totals are still on my phone, and the corrected ones are on the desktop.",
    /* The words `prototypeDecisionText` sends for an answered form. */
    form: "Operator decision\nAsked: Rounding of old receipts, 09:20 UTC\nRound: Rounding of old receipts\n\nAnswers:\n1. What happens to the totals already saved?\n   b) Keep them as they are (recommended)\n2. Which receipts are checked first? (several allowed)\n   a) The ones with two tax rates\n   c) The refunds\n\nComment:\nStart with last week.\n\nEnd of prototype review decision.",
    agent: "The rounding change is correct. One case is missing: a refund with two tax rates.",
    tick: "Two tasks are waiting for you. The oldest has not moved for an hour.",
    reply: "Understood.",
  },
  uk: {
    short: "Перевір підсумки ще раз.", seen: "Ось що я бачу.",
    long: "Чеки за минулий тиждень на телефоні досі показують старі підсумки, а на комп'ютері вже виправлені. Я відкрив три з них поруч, і різниця завжди одна копійка, завжди в чеках із двома ставками податку. Подивися, будь ласка, чи не зберігає телефон власну копію підсумку, яку більше ніколи не оновлює. Якщо так, один раз очисти цю копію після оновлення, а решту лиши як є, бо люди користуються застосунком просто зараз, і ніхто не має входити знову або втратити чек, який ще не надіслано.",
    lines: "Перед публікацією:\n- запусти перевірки чеків\n- відкрий один старий чек\n- запиши, що змінилося",
    count: "2 чеки",
    nobody: "На телефоні досі старі підсумки, а на комп'ютері вже виправлені.",
    form: "Operator decision\nAsked: Округлення старих чеків, 09:20 UTC\nRound: Округлення старих чеків\n\nAnswers:\n1. Що робити з уже збереженими підсумками?\n   b) Лишити як є (recommended)\n2. Які чеки перевірити першими? (several allowed)\n   a) Із двома ставками податку\n   c) Повернення\n\nComment:\nПочни з минулого тижня.\n\nEnd of prototype review decision.",
    agent: "Зміна округлення правильна. Бракує одного випадку: повернення з двома ставками податку.",
    tick: "На тебе чекають дві задачі. Найстаріша не рухалася годину.",
    reply: "Зрозуміло.",
  },
} as const;

/** A message that is a picture alone, and the answer to it: nothing else of the conversation is there to say who sent it. */
export const pictureSteps = (lang: Lang, picture: string): Step[] => [{ ask: "", pictures: [picture] }, { say: PEOPLE[lang].reply }];

/** A command, a person's message, and a command the engine wrote down after the
    message although it began before it (`LATE` ms earlier than its line says). */
export const orderSteps = (lang: Lang): Step[] => [
  { id: "early", run: "bun test src/receipts", out: "48 pass" }, { ask: PEOPLE[lang].short }, { id: "late", run: "git status --short", out: "" }, { say: PEOPLE[lang].reply },
];
export const LATE = 9_000;

/** Every kind of message a conversation gets, each with a short answer after it. */
export function peopleSteps(lang: Lang, pictures: readonly string[]): Step[] {
  const text = PEOPLE[lang];
  return [
    { ask: text.short }, { ask: text.seen, pictures: pictures.slice(1) }, { ask: "", pictures: pictures.slice(0, 1) }, { ask: text.long }, { ask: text.count }, { ask: text.lines }, { ask: text.form }, { ask: text.nobody, nobody: true as const },
    { ask: text.agent, by: "reviewer" }, { ask: text.tick, by: "seat-tick" },
  ].flatMap((step): Step[] => [step, { say: text.reply }]);
}

/** What each call of `kindSteps` added to the context: one in every band, and the last one red. */
export const KIND_TOKENS = { k1: 420, k2: 1_360, k3: 180, k4: 3_100, k5: 12_400, k6: 640, k7: 210, k8: 1_590, k9: 30, k10: 27_800 } as const;

const KINDS = {
  en: {
    ask: "Now the receipt's own page. Look at how others round a tax with two rates, and check it against the catalogue.",
    task: "Check the receipt's page", name: "page_reader", tell: "Look at the printed copy too", query: "rounding tax with two rates",
    plan: ["Round once per receipt", "Compare with the catalogue", "Check the printed copy"],
    look: "The page repeats the old rounding. I'll change it and compare.", done: "The page rounds once now, and the catalogue agrees with it.",
  },
  uk: {
    ask: "Тепер сторінка самого чека. Подивися, як інші округлюють податок із двома ставками, і звір із каталогом.",
    task: "Перевірити сторінку чека", name: "page_reader", tell: "Подивися й на друковану копію", query: "округлення податку з двома ставками",
    plan: ["Округлювати один раз на чек", "Звірити з каталогом", "Перевірити друковану копію"],
    look: "Сторінка повторює старе округлення. Зміню його і звірю.", done: "Сторінка тепер округлює один раз, і каталог із нею збігається.",
  },
} as const;

/** One call of every kind either engine makes, and a record neither is known to write. */
export function kindSteps(lang: Lang, picture: string): Step[] {
  const text = KINDS[lang];
  const file = "/workspace/demo/src/receipts/page.ts";
  return [
    { ask: text.ask },
    { id: "a1", does: { kind: "agent", task: text.task, name: text.name }, out: "started" },
    { id: "a2", does: { kind: "tell", words: text.tell, name: text.name }, out: "sent" },
    { record: "weather" },
    { say: text.look },
    { id: "k1", read: file, out: "export const page = (receipt) => receipt.lines.map(round);" },
    { id: "k2", does: { kind: "search", what: "round", where: "src/receipts" }, out: "src/receipts/page.ts:1" },
    { id: "k3", does: { kind: "edit", file, was: "receipt.lines.map(round)", now: "round(receipt.total)" }, out: "ok" },
    { id: "k4", does: { kind: "web", query: text.query }, out: "Rounding a tax", ms: 2_300 },
    { id: "k5", does: { kind: "mcp", server: "catalog", tool: "find_receipts", args: { rates: 2 } }, out: "24 receipts", ms: 1_200 },
    { id: "k6", does: { kind: "plan", steps: text.plan }, out: "ok" },
    { id: "k7", does: { kind: "picture", file: "/workspace/demo/shots/receipt.png", data: picture }, out: "" },
    { id: "k8", run: "bun run compare --rates 2", out: "24 the same", ms: 3_400 },
    { id: "k9", does: { kind: "refused", command: "rm -r saved-receipts" }, out: "" },
    { id: "k10", run: "bun test src/receipts --coverage", out: "49 pass", ms: 14_000 },
    { say: text.done },
  ];
}
