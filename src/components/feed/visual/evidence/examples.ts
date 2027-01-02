import { componentSpans } from "@/lib/visual/componentSpans";

import real from "./realAnswers.json";

/*
 * The conversations of the visual components' evidence
 * (docs/investigations/intelligent-ui.md, section 6): eight examples and the
 * states that accompany them, each as the question an operator asks and the
 * answer text an agent writes.
 *
 * The answers of examples 1 to 8 are what real Claude and Codex turns wrote,
 * in English and Ukrainian, when given the grammar paragraph the Viewer's MCP
 * server carries and the data of each question (realAnswers.json, cut at the
 * `=== N ===` lines the turn was asked to write). The other states are built
 * here, so each shows exactly one thing. Every name, number and date in the
 * data is invented.
 */

export type Lang = "en" | "uk";
export type Engine = "claude" | "codex";

/** Answer `number` of the real turn of `engine` in `lang`: the text after its `=== N ===` line, trimmed. */
export function realAnswer(engine: Engine, lang: Lang, number: number): string {
  const text = REAL_TEXT[engine][lang];
  const sections = text.split(/^=== (\d+) ===$/m);
  for (let at = 1; at < sections.length; at += 2) if (Number(sections[at]) === number) return sections[at + 1]!.trim();
  throw new Error(`the ${engine} ${lang} turn has no answer ${number}`);
}

/** The whole answer each real turn wrote. */
export const REAL_TEXT = real.answers as Record<Engine, Record<Lang, string>>;

export interface Example {
  /** The variant number printed on the frame. */
  number: number;
  name: string;
  ask: string;
  answer: string;
  /** How the answer reaches the feed: a settled transcript row, or a live turn. */
  mode?: "settled" | "live-open" | "live-closed" | "interrupted";
}

const fence = (lang: string, body: string) => "```" + lang + "\n" + body + "\n```";
const json = (value: unknown) => JSON.stringify(value);

const DAYS14 = Array.from({ length: 14 }, (_, i) => `2026-11-${17 + i}`);
const DAYS10 = Array.from({ length: 10 }, (_, i) => `2026-11-${21 + i}`);

export function laneSchema(L: (en: string, uk: string) => string): string {
  return [
    "flowchart TD",
    `  accTitle: ${L("Lane schema", "Схема лінії")}`,
    `  B[${L("Build", "Збірка")}] --> R{${L("Review", "Рев'ю")}}`,
    `  R -- ${L("pass", "схвалено")} --> M[${L("Merge", "Злиття")}]`,
    `  R -- ${L("findings", "зауваження")} --> F[${L("Fix", "Виправлення")}]`,
    `  F -- ${L("new head", "новий коміт")} --> R`,
    `  M --> D[${L("Deploy", "Деплой")}]`,
    /* Two columns at most, so the drawing fits a phone. */
    `  F -- ${L("3 rounds used", "3 раунди вичерпано")} --> P[${L("Parked for the operator", "Чекає на оператора")}]`,
  ].join("\n");
}

export function sequence(L: (en: string, uk: string) => string): string {
  return [
    "sequenceDiagram",
    `  accTitle: ${L("One message, from the composer to the feed", "Одне повідомлення: від поля вводу до стрічки")}`,
    `  participant O as ${L("Operator", "Оператор")}`,
    "  participant V as Viewer",
    "  participant H as Runtime host",
    `  participant E as ${L("Engine", "Рушій")}`,
    `  O->>V: ${L("Send message", "Повідомлення")}`,
    `  V->>H: ${L("Admit delivery", "Прийняти доставку")}`,
    `  H->>E: ${L("Start turn", "Почати хід")}`,
    `  E-->>H: ${L("Text delta (repeats)", "Дельта тексту (повтор)")}`,
    `  H-->>V: ${L("Live event (repeats)", "Жива подія (повтор)")}`,
    `  E->>H: ${L("Turn completed", "Хід завершено")}`,
    `  Note over V,H: ${L("The transcript row replaces the live row", "Рядок транскрипту замінює живий рядок")}`,
    `  V-->>O: ${L("Answer in the feed", "Відповідь у стрічці")}`,
  ].join("\n");
}

export function stateDiagram(L: (en: string, uk: string) => string): string {
  return [
    "stateDiagram-v2",
    `  accTitle: ${L("States of a pipeline stage", "Стани етапу лінії")}`,
    `  [*] --> ${L("Queued", "Черга")}`,
    `  ${L("Queued", "Черга")} --> ${L("Running", "Працює")}: ${L("worker slot", "вільний слот")}`,
    `  ${L("Running", "Працює")} --> ${L("Review", "Рев'ю")}: ${L("stage report", "звіт етапу")}`,
    `  ${L("Review", "Рев'ю")} --> ${L("Running", "Працює")}: ${L("findings", "зауваження")}`,
    `  ${L("Review", "Рев'ю")} --> ${L("Published", "Опубліковано")}: ${L("pass", "схвалено")}`,
    `  ${L("Running", "Працює")} --> ${L("Parked", "Припарковано")}: ${L("needs decision", "потрібне рішення")}`,
    `  ${L("Parked", "Припарковано")} --> ${L("Running", "Працює")}: ${L("answer", "відповідь")}`,
    `  ${L("Published", "Опубліковано")} --> [*]`,
  ].join("\n");
}

/* 21-22 and 28-29 November 2026 are the two weekends of the range: the
   series dip there, and the answers that describe them say so. */
export function costChart(L: (en: string, uk: string) => string) {
  return {
    type: "line",
    title: L("Cost per day, 17–30 November", "Витрати за день, 17–30 листопада"),
    unit: "$",
    x: DAYS14,
    series: [
      { name: "Claude", data: [41.2, 47.9, 44.7, 52.3, 22.4, 19.8, 43.1, 49.6, 55.2, 58.4, 61.8, 38, 27.3, 46.5] },
      { name: "Codex", data: [18.9, 31.2, 20.1, 25.7, 12.6, 9.4, 21.8, 24.3, 28.9, 30.2, 33.5, 22.4, 14.1, 26.7] },
    ],
  };
}

function lanesTable(L: (en: string, uk: string) => string): string {
  const rows = [
    ["intelligent-ui-8", L("prototype", "прототип"), "fable-5.2", "2026-11-30 16:42", "0", "$4.10"],
    ["relay-reply-routing", L("review", "рев'ю"), "sol-6.2", "2026-11-30 09:15", "2", "$11.84"],
    ["phone-swipe-back", L("fix", "виправлення"), "opus-5.5", "2026-11-29 21:03", "3", "$27.40"],
    ["disk-warning-card", L("build", "збірка"), "opus-5.5", "2026-11-30 13:27", "1", "$6.95"],
    ["state-sqlite-3-39", L("merge", "злиття"), "sol-6.2", "2026-11-28 07:50", "4", "$38.02"],
    ["seat-tick-slider", L("visual check", "візуальна перевірка"), "sonnet-5.5", "2026-11-30 11:08", "1", "$3.36"],
    ["codex-history-paging", L("review", "рев'ю"), "sol-6.2", "2026-11-27 18:31", "5", "$52.70"],
    ["onboarding-accounts", L("build", "збірка"), "opus-5.5", "2026-11-30 15:59", "0", "$2.18"],
  ];
  const head = [L("Lane", "Лінія"), L("Stage", "Етап"), L("Model", "Модель"), L("Started", "Початок"), L("Rounds", "Раунди"), L("Cost", "Вартість")];
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((row) => `| \`${row[0]}\` | ${row.slice(1).join(" | ")} |`)].join("\n");
}

export function examples(lang: Lang, engine: Engine = "claude"): Example[] {
  const L = (en: string, uk: string) => (lang === "uk" ? uk : en);
  const list: Example[] = [
    {
      number: 1,
      name: L("Line chart: cost per day", "Лінійний графік: витрати за день"),
      ask: L("How much did the two engines cost per day over the last two weeks?", "Скільки коштували обидва рушії за день протягом останніх двох тижнів?"),
      answer: realAnswer(engine, lang, 1),
    },
    {
      number: 2,
      name: L("Stacked bars: lanes finished per day", "Стовпці зі складанням: завершені лінії за день"),
      ask: L("How many lanes finished each day, and how did they end?", "Скільки ліній завершувалося щодня і чим вони закінчувалися?"),
      answer: realAnswer(engine, lang, 2),
    },
    {
      number: 3,
      name: L("Area chart: tokens per day by model", "Площинний графік: токени за день за моделями"),
      ask: L("Show token use per day by model.", "Покажи використання токенів за день за моделями."),
      answer: realAnswer(engine, lang, 3),
    },
    {
      number: 4,
      name: L("Scatter chart: review rounds and lane duration", "Точковий графік: раунди рев'ю і тривалість лінії"),
      ask: L("Do more review rounds mean longer lanes?", "Чи більше раундів рев'ю означає довші лінії?"),
      answer: realAnswer(engine, lang, 4),
    },
    {
      number: 5,
      name: L("Flowchart: lane schema", "Блок-схема: схема лінії"),
      ask: L("Draw the lane schema with the fix loop.", "Намалюй схему лінії з циклом виправлень."),
      answer: realAnswer(engine, lang, 5),
    },
    {
      number: 6,
      name: L("Flowchart with groups: architecture", "Блок-схема з групами: архітектура"),
      ask: L("Show how the Viewer, the runtime host, the engines, the MCP server and the state fit together.", "Покажи, як пов'язані Viewer, runtime host, рушії, MCP-сервер і стан."),
      answer: realAnswer(engine, lang, 6),
    },
    {
      number: 7,
      name: L("Sortable table: open lanes", "Таблиця з сортуванням: відкриті лінії"),
      ask: L("List the open lanes with their stage, model, start, rounds and cost.", "Перелічи відкриті лінії: етап, модель, початок, раунди й вартість."),
      answer: realAnswer(engine, lang, 7),
    },
    {
      number: 8,
      name: L("Cards: timeline, key metrics, comparison", "Картки: хронологія, ключові метрики, порівняння"),
      ask: L("How did today's deploy go, and should the next one be a full restart?", "Як пройшов сьогоднішній деплой і чи робити наступний повним перезапуском?"),
      answer: realAnswer(engine, lang, 8),
    },
  ];

  const chart = fence("chart", json(costChart(L)));
  list.push(
    {
      number: 9,
      name: L("State: a block whose fence is still open", "Стан: блок, огорожу якого ще не закрито"),
      ask: L("How much did the two engines cost per day?", "Скільки коштували обидва рушії за день?"),
      /* The answer as it has arrived so far: the chart's JSON is half written. */
      answer: [
        L("Here is the cost per day for both engines.", "Ось витрати за день для обох рушіїв."),
        "",
        chart.slice(0, 372),
      ].join("\n"),
      mode: "live-open",
    },
    {
      number: 10,
      name: L("State: a block that fails validation", "Стан: блок, що не пройшов перевірку"),
      ask: L("How much did the two engines cost per day?", "Скільки коштували обидва рушії за день?"),
      /* Two series of different lengths: the schema refuses it and the source is shown. */
      answer: [
        L("Here is the cost per day for both engines.", "Ось витрати за день для обох рушіїв."),
        "",
        fence("chart", json({ ...costChart(L), x: DAYS14.slice(0, 5), series: [{ name: "Claude", data: [41.2, 38, 44.7, 52.3, 47.9] }, { name: "Codex", data: [18.9, 22.4] }] })),
        "",
        L("Codex follows the same weekly shape.", "Codex повторює той самий тижневий ритм."),
      ].join("\n"),
    },
    {
      number: 11,
      name: L("State: an interrupted block", "Стан: перерваний блок"),
      ask: L("How much did the two engines cost per day?", "Скільки коштували обидва рушії за день?"),
      /* A valid body with no closing fence, and the message is complete. */
      answer: [
        L("Here is the cost per day for both engines.", "Ось витрати за день для обох рушіїв."),
        "",
        "```chart",
        json({ ...costChart(L), x: DAYS14.slice(0, 5), series: [{ name: "Claude", data: [41.2, 38, 44.7, 52.3, 47.9] }, { name: "Codex", data: [18.9, 22.4, 20.1, 25.7, 31.2] }] }),
      ].join("\n"),
      mode: "interrupted",
    },
    {
      number: 12,
      name: L("One long answer: chart, diagram and table", "Одна довга відповідь: графік, діаграма й таблиця"),
      ask: L("Give me the weekly report: cost, how a message travels, and the open lanes.", "Дай тижневий звіт: витрати, шлях повідомлення і відкриті лінії."),
      answer: [
        L("**Cost.** Claude cost $608.20 and Codex $319.80 over the fourteen days.", "**Витрати.** За чотирнадцять днів Claude коштував 608,20 $, Codex — 319,80 $."),
        "",
        chart,
        "",
        L("**How a message travels.** The live row is replaced by the transcript row when the turn completes.", "**Шлях повідомлення.** Коли хід завершується, живий рядок замінюється рядком транскрипту."),
        "",
        fence("mermaid", sequence(L)),
        "",
        L("**Open lanes.** Eight are open; one is past four rounds.", "**Відкриті лінії.** Відкрито вісім; одна пройшла понад чотири раунди."),
        "",
        lanesTable(L),
      ].join("\n"),
    },
    {
      number: 13,
      name: L("Sequence and state diagrams", "Діаграма послідовності й діаграма станів"),
      ask: L("Draw how one message travels and the states of a stage.", "Намалюй шлях одного повідомлення і стани етапу."),
      answer: [
        L("One message, from the composer to the feed:", "Одне повідомлення, від поля вводу до стрічки:"),
        "",
        fence("mermaid", sequence(L)),
        "",
        L("The states of a pipeline stage:", "Стани етапу лінії:"),
        "",
        fence("mermaid", stateDiagram(L)),
      ].join("\n"),
    },
  );
  return list;
}

/** A reopened long conversation: twelve answers, each with one diagram. */
export function twelveDiagrams(lang: Lang): { ask: string; answer: string }[] {
  const L = (en: string, uk: string) => (lang === "uk" ? uk : en);
  return Array.from({ length: 12 }, (_, i) => ({
    ask: L(`Draw the schema of lane ${i + 1}.`, `Намалюй схему лінії ${i + 1}.`),
    answer: [
      L(`Lane ${i + 1} follows the usual loop.`, `Лінія ${i + 1} проходить звичайне коло.`),
      "",
      /* Twelve different sources, so no drawing comes from the cache. */
      fence("mermaid", `${[laneSchema, stateDiagram, sequence][i % 3](L)}\n${i % 3 === 2 ? `  Note over O,V: ${L("lane", "лінія")} ${i + 1}` : i % 3 === 1 ? `  note right of ${L("Queued", "Черга")}: ${L("lane", "лінія")} ${i + 1}` : `  D --> L${i}[${L("lane", "лінія")} ${i + 1}]`}`),
    ].join("\n"),
  }));
}

/** One piece of an answer as the tool shows it: the words, or a call of `show_visual`. */
export type ShownPart = { text: string } | { call: { kind: string; title?: string; data: unknown } };

/** A pipe table's text as the call that shows the same table. */
function tableCall(rows: string[]): ShownPart {
  const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
  const [columns, , ...body] = rows.map(cells);
  return { call: { kind: "table", data: { columns, rows: body } } };
}

/** The same answer from an agent that shows its figures with `show_visual`: each block is a call between the words around it. */
export function shownByTool(answer: string): ShownPart[] {
  const parts: ShownPart[] = [];
  const words = (text: string) => {
    const lines = text.split("\n");
    const first = lines.findIndex((line) => line.trim().startsWith("|"));
    if (first < 0) { if (text.trim()) parts.push({ text: text.trim() }); return; }
    const rest = lines.findIndex((line, at) => at > first && !line.trim().startsWith("|"));
    const end = rest < 0 ? lines.length : rest;
    words(lines.slice(0, first).join("\n"));
    parts.push(tableCall(lines.slice(first, end)));
    words(lines.slice(end).join("\n"));
  };
  let at = 0;
  for (const span of componentSpans(answer)) {
    words(answer.slice(at, span.start));
    at = span.end;
    const body = answer.slice(span.start, span.end).trim().split("\n").slice(1, -1).join("\n");
    if (span.lang === "mermaid") { parts.push({ call: { kind: "mermaid", title: body.match(/^\s*accTitle:\s*(.+)$/m)?.[1], data: body } }); continue; }
    const { title, ...data } = JSON.parse(body) as { title?: string };
    parts.push({ call: { kind: span.lang, ...(title ? { title } : {}), data } });
  }
  words(answer.slice(at));
  return parts;
}
