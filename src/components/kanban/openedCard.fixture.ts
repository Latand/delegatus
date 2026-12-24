import { buildPipeline } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { ASTRA, at, busy, file, INVOICE_NOW, INVOICE_PROJECT, invoiceRecords, OPUS, roleOf, SONNET, spentOf, TERRA, type InvoiceRecords, type Lang, type Say } from "./invoiceBoard.fixture";

/*
 * The opened card's scenes on real records (docs/design/board-rewrite/README.md,
 * "The opened card"), invented and awkward on purpose:
 *
 *   parts    three pipelines, one at work with two stages run twice, one
 *            paused on a second try, one merged, and two conversations outside
 *   receipt  nine conversations over three days and no pipeline, two at work
 *   night    two pipelines at work side by side
 *   long     one pipeline of twenty runs
 *
 * They stand over the drawn board's own records. Times are minutes since the
 * day's midnight; yesterday is negative.
 */

const DAY = 1440, NOW = 16 * 60 + 5;
const clock = (value: string, day = 0) => { const [h, m] = value.split(":").map(Number); return day * DAY + h! * 60 + m!; };
const since = (minute: number) => NOW - minute;

type Attempt = Pipeline["runs"][number]["attempts"][number];
interface Run { stage: string; from: number; to: number | null; result?: Say; /** Sent the work back to this stage. */ back?: string; paused?: boolean; now?: Say }
interface Lane { id: string; title: Say; stages: string[]; runs: Run[]; stand: "run" | "pause" | "merged"; pr?: number }
interface Loose { id: string; title: Say; model: string; from: number; to: number | null; role?: string; now?: Say; killed?: boolean }
interface Work { id: string; title: Say; percent: number; spent: Array<readonly [model: string, tokens: number, usd: number | null]>; summary?: { head: Say; text: Say; left: Say }; note?: { from: number; text: Say }; lanes: Lane[]; loose: Loose[] }

const run = (stage: string, from: string, to: string | null, result?: Say, more: Partial<Run> = {}): Run => ({ stage, from: clock(from), to: to === null ? null : clock(to), result, ...more });
const talk = (id: string, title: Say, model: string, from: string, to: string | null, day = 0, more: Partial<Loose> = {}): Loose => ({ id, title, model, from: clock(from, day), to: to === null ? null : clock(to, day), ...more });

const WORKS: Work[] = [
  {
    id: "parts", percent: 60, spent: [[OPUS, 1_900_000, 6.61], [SONNET, 640_000, 0.96], [ASTRA, 510_000, 0.95], [TERRA, 80_000, null]],
    title: ["Оплата частинами на касі та на сайті: угоди з двома банками, графік платежів і повернення", "Pay in parts at the till and online: contracts with two banks, a payment schedule and refunds"],
    summary: {
      head: ["Обидва банки вже приймають оплату частинами", "Both banks already accept payment in parts"],
      text: ["Покупець обирає від двох до шести платежів, банк відповідає за дві секунди. У рахунку ще немає дат і сум.", "The buyer picks two to six payments and the bank answers in two seconds. The invoice has no dates or amounts yet."],
      left: ["графік у рахунку, потім повернення частини покупки.", "the schedule on the invoice, then a refund of part of a purchase."],
    },
    note: { from: clock("12:51"), text: ["Перша справжня угода на 4 платежі пройшла в тестовому магазині.", "The first real contract for 4 payments went through in the test shop."] },
    lanes: [
      {
        id: "plan", title: ["Графік платежів у рахунку", "Payment schedule on the invoice"], stages: ["plan", "design", "critic", "build", "review", "verify"], stand: "run",
        runs: [
          run("plan", "13:20", "13:29", ["Кожен платіж округлюється вгору, різниця йде в останній", "Each payment rounds up, the last one takes the difference"]),
          run("design", "13:32", "14:03", ["Шість платежів без прокручування", "Six payments fit without scrolling"]),
          run("critic", "14:05", "14:12", ["Дати зливаються із сумами", "Dates run into amounts"], { back: "design" }),
          run("design", "14:14", "14:36", ["Дати й суми розведено, прострочений платіж підписано", "Dates and amounts apart, an overdue payment has its label"]),
          run("critic", "14:38", "14:43", ["Прийнято без зауважень", "Accepted with no notes"]),
          run("build", "14:46", null, undefined, { now: ["Переносить платіж із вихідного на понеділок", "Moving a weekend payment to Monday"] }),
        ],
      },
      {
        id: "refund", title: ["Повернення покупки, взятої частинами", "Refund of a purchase paid in parts"], stages: ["plan", "build", "review", "merge"], stand: "pause",
        runs: [
          run("plan", "12:10", "12:21", ["Сплачене повертає каса, решту списує банк", "The till returns what was paid, the bank cancels the rest"]),
          run("build", "12:24", "13:12", ["Уся сума повертається одним чеком", "The full amount comes back on one receipt"]),
          run("review", "13:14", "13:26", ["Борг не меншає", "The debt stays the same"], { back: "build" }),
          run("build", "13:28", "14:02", undefined, { paused: true }),
        ],
      },
      {
        id: "banks", title: ["Підключення двох банків", "Connecting the two banks"], stages: ["plan", "build", "review", "merge"], stand: "merged", pr: 421,
        runs: [
          run("plan", "11:20", "11:28", ["Запит один, різняться лише підписи", "One request, only the signatures differ"]),
          run("build", "11:30", "12:22", ["Обидва банки відповідають за 2 с", "Both banks answer within 2 s"]),
          run("review", "12:24", "12:38", ["Прийнято, повтор не створює другої угоди", "Accepted, a repeat makes no second contract"]),
          run("merge", "12:40", "12:43", ["Усі перевірки пройдено", "All checks passed"]),
        ],
      },
    ],
    loose: [
      talk("terms", ["Умови розстрочки у двох банках", "Instalment terms of the two banks"], TERRA, "11:05", "11:28", 0, { role: "architect" }),
      talk("texts", ["Тексти для касира", "Texts for the cashier"], SONNET, "15:48", null, 0, { now: ["Пише підказку про перший платіж", "Writing the hint about the first payment"] }),
    ],
  },
  {
    id: "receipt", percent: 70, spent: [[OPUS, 210_000, 0.73], [SONNET, 380_000, 0.57], [ASTRA, 420_000, 0.78], [TERRA, 150_000, null]],
    title: ["Чому каса в третьому магазині друкує той самий чек двічі", "Why the till in shop three prints the same receipt twice"],
    summary: {
      head: ["Чек повторює драйвер принтера, не каса", "The printer driver repeats the receipt, not the till"],
      text: ["Якщо принтер мовчить довше ніж дві секунди, драйвер друкує ще раз. Так буває лише в годину пік.", "When the printer stays silent for over two seconds, the driver prints again. It happens only at rush hour."],
      left: ["підтвердити на тестовій касі й обрати, що змінити.", "confirm it on a test till and choose what to change."],
    },
    lanes: [],
    loose: [
      talk("journal", ["Журнал принтера за грудень", "The printer log for December"], SONNET, "15:52", null, 0, { now: ["Звіряє журнал із чеками, пройшов 260 з 410", "Matching the log to receipts, 260 of 410 done"] }),
      talk("repeat", ["Подвійний друк на тестовій касі", "The double print on a test till"], ASTRA, "15:31", null, 0, { role: "verifier", now: ["Повторює збій із затримкою відповіді 3 с", "Repeating the fault with a 3 s answer delay"] }),
      talk("driver", ["Що змінила нова версія драйвера", "What the new driver version changed"], ASTRA, "10:12", "10:53", 0, { role: "architect" }),
      talk("delay", ["Як швидко відповідає принтер", "How fast the printer answers"], SONNET, "9:20", "9:38"),
      talk("till", ["Чи винна сама програма каси", "Whether the till program is at fault"], OPUS, "16:40", "17:52", -1),
      talk("network", ["Мережа трьох магазинів", "The network of the three shops"], TERRA, "14:05", "14:32", -1, { role: "architect", killed: true }),
      talk("count", ["Скільки чеків надруковано двічі", "How many receipts were printed twice"], TERRA, "11:30", "11:39", -1),
      talk("cashiers", ["Коли це помічають касири", "When the cashiers notice it"], SONNET, "17:10", "17:16", -2),
      talk("first", ["Перший огляд скарги", "A first look at the complaint"], SONNET, "16:48", "17:03", -2),
    ],
  },
  {
    id: "night", percent: 35, spent: [[OPUS, 330_000, 1.15], [SONNET, 120_000, 0.18], [ASTRA, 40_000, 0.08]], title: ["Нічний звіт про виторг усіх магазинів", "A nightly revenue report for every shop"], loose: [],
    lanes: [
      { id: "collect", title: ["Збір виторгу з кас", "Collecting revenue from the tills"], stages: ["plan", "build", "review", "verify"], stand: "run", runs: [run("plan", "15:24", "15:37", ["Із закритих змін, а не з чеків", "From closed shifts, not from receipts"]), run("build", "15:39", null, undefined, { now: ["Читає каси без зв’язку", "Reading the tills that are offline"] })] },
      { id: "page", title: ["Сторінка звіту", "The report page"], stages: ["design", "critic", "build"], stand: "run", runs: [run("design", "15:26", "15:58", ["Графік угорі, магазини під ним", "The chart on top, the shops under it"]), run("critic", "16:02", null, undefined, { now: ["Перевіряє підписи магазинів", "Checking the shop labels"] })] },
    ],
  },
  {
    id: "long", percent: 85, spent: [[OPUS, 2_400_000, 8.35], [ASTRA, 1_100_000, 2.05]], title: ["Звірка залишків у каси та складу", "Matching the stock of the till and the warehouse"], loose: [],
    lanes: [{
      id: "match", title: ["Звірка залишків у каси та складу", "Matching the stock of the till and the warehouse"], stages: ["build", "review", "verify"], stand: "run",
      runs: Array.from({ length: 20 }, (_, index): Run => {
        const from = clock("15:40") - (19 - index) * 70, last = index === 19;
        return index % 2
          ? { stage: "review", from, to: last ? null : from + 14, ...(last ? { now: ["Перевіряє склад на 40 тисяч позицій", "Checking a warehouse of 40 thousand lines"] as Say } : { back: "build", result: ["Залишок розходиться після повернення", "The stock differs after a refund"] as Say }) }
          : { stage: "build", from, to: from + 48, result: ["Різницю знайдено і виправлено", "The difference is found and fixed"] };
      }),
    }],
  },
];

const says = (words: string) => ({ plan: { current: words } }) as unknown as Partial<FileEntry>;

function laneRecords(work: Work, lane: Lane, say: (text: Say) => string): { pipeline: Pipeline; files: FileEntry[] } {
  const id = `lane-${work.id}-${lane.id}`;
  const files: FileEntry[] = [];
  const pipeline = buildPipeline({
    id, task: say(lane.title), taskIds: [work.id], project: INVOICE_PROJECT, repoDir: "/fixture/atlas", srcPath: null, srcConversationId: null, now: at(since(lane.runs[0]!.from) + 2),
    stages: lane.stages.map((stage, index) => ({ id: stage, kind: "run" as const, prompt: `${stage}.`, next: lane.stages[index + 1] ?? null, role: { roleId: roleOf(stage).roleId }, effectiveRole: roleOf(stage) })),
  });
  const count = new Map<string, number>();
  let before: { stage: string; n: number; back?: string } | null = null;
  for (const entry of lane.runs) {
    const n = (count.get(entry.stage) ?? 0) + 1;
    count.set(entry.stage, n);
    const { model } = roleOf(entry.stage);
    const from = since(entry.from), to = entry.to === null ? null : since(entry.to);
    const member = file(`${id}-${entry.stage}-${n}`, `${say(lane.title)} — ${entry.stage[0]!.toUpperCase()}${entry.stage.slice(1)}`, model, {
      sessionStartedAt: at(from), mtime: INVOICE_NOW / 1000 - (to ?? 0) * 60 - 20, lastAgentWorkAt: INVOICE_NOW - (to ?? 0) * 60_000, lastTurn: { startedAt: INVOICE_NOW - from * 60_000, endedAt: to === null ? null : INVOICE_NOW - to * 60_000 },
      ...(to === null ? busy(from) : {}), ...(entry.now ? says(say(entry.now)) : {}),
    });
    files.push(member);
    const attempt = {
      n, effectiveRole: roleOf(entry.stage), launchId: null, conversationId: member.conversationId!, sessionId: null, agentPath: member.path, paneId: null, flowId: null, input: null, output: null, error: null,
      activatedBy: before ? { stageId: before.stage, attempt: before.n, edge: before.back ? "fail" : "pass" } : null,
      verdict: to === null || entry.paused ? null : { status: entry.back ? "fail" : "pass", findings: [] }, startedAt: at(from), completedAt: to === null || entry.paused ? null : at(to),
      state: to === null || entry.paused ? "running" : entry.back ? "failed" : "passed",
      ...(entry.result ? { report: { verdict: { status: entry.back ? "fail" : "pass", findings: [] }, summary: null, result: say(entry.result) } } : {}), ...(entry.paused ? { suspension: { reason: "pause", detail: "", requestedAt: at(to! + 1), stoppedAt: at(to!) } } : {}),
    } as unknown as Attempt;
    const own = pipeline.runs.find((one) => one.stageId === entry.stage);
    if (own) own.attempts.push(attempt); else pipeline.runs.push({ stageId: entry.stage, attempts: [attempt] });
    before = { stage: entry.stage, n, back: entry.back };
  }
  const last = lane.runs.at(-1)!;
  const cursor = { stageId: last.stage, state: "running", input: null, activatedBy: null } as Pipeline["cursor"];
  const ended = since(last.to ?? NOW);
  Object.assign(pipeline, lane.stand === "run" ? { state: "running", cursor }
    : lane.stand === "pause" ? { state: "paused", pausedState: "running", pausedAt: at(ended), stateDetail: "paused", pause: { reason: "Waits for the payment schedule", actor: { kind: "agent", role: "orchestrator", conversationId: "conversation_invoice-seat", designatedSeat: true } }, cursor }
      : { state: "completed", cursor: null, closedAt: at(ended), stateDetail: "completed", merge: {
        state: "merged", by: "auto-merge", repository: "acme/atlas", prNumber: lane.pr, policyChangedAt: at(5000), reviewedHead: "0", chain: ["0"], updates: [], seenChecks: [], head: null, headSeenAt: null, lastChecks: null, readAt: at(1), nextReadAt: null,
        requestedAt: at(ended + 3), mergedHead: null, mergeCommit: null, method: null, mergedAt: at(ended), attempts: 0, reason: null, blockedAt: null, updatedAt: at(ended),
      } });
  return { pipeline, files };
}

function looseRecord(work: Work, one: Loose, say: (text: Say) => string): FileEntry {
  const from = since(one.from), to = one.to === null ? null : since(one.to);
  return file(`talk-${work.id}-${one.id}`, say(one.title), one.model, {
    sessionStartedAt: at(from), ...(one.role ? { durableLineage: { kind: "spawn", role: one.role, parentConversationId: null, reviewsConversationId: null, memberships: [] } } as unknown as Partial<FileEntry> : {}),
    ...(to === null ? busy(from) : { mtime: INVOICE_NOW / 1000 - to * 60, lastAgentWorkAt: INVOICE_NOW - to * 60_000, lastTurn: { startedAt: INVOICE_NOW - from * 60_000, endedAt: one.killed ? null : INVOICE_NOW - to * 60_000 } }),
    /* Its host stopped with the turn still open. */
    ...(one.killed ? { proc: "killed" } as Partial<FileEntry> : {}), ...(one.now ? says(say(one.now)) : {}),
  });
}

/** What each of these tasks spent, for the route that answers it. */
export const openedCardSpend = () => WORKS.map((work) => [work.id, spentOf(work.spent)] as const);

/** The drawn board with these tasks over its own; `only` leaves the named ones. */
export function openedCardRecords(lang: Lang, only?: readonly string[]): InvoiceRecords {
  const say = (text: Say) => text[lang === "uk" ? 0 : 1];
  const board = invoiceRecords(lang);
  const tasks: BoardTask[] = [], pipelines: Pipeline[] = [], files: FileEntry[] = [];
  for (const [index, work] of WORKS.filter((one) => !only || only.includes(one.id)).entries()) {
    const lanes = work.lanes.map((lane) => laneRecords(work, lane, say));
    const loose = work.loose.map((one) => ({ one, entry: looseRecord(work, one, say) }));
    pipelines.push(...lanes.map((lane) => lane.pipeline));
    files.push(...lanes.flatMap((lane) => lane.files), ...loose.map(({ entry }) => entry));
    tasks.push({
      id: work.id, project: INVOICE_PROJECT, text: say(work.title), status: "assigned", placement: "unplaced", createdAt: at(3 * DAY), updatedAt: at(index), progress: { value: work.percent, setAt: at(5), by: { kind: "operator" } },
      ...(work.note ? { note: { text: say(work.note.text), author: { kind: "orchestrator", conversationId: "conversation_invoice-seat" }, updatedAt: at(since(work.note.from)) } } : {}),
      ...(work.summary ? { summary: { headline: say(work.summary.head), text: say(work.summary.text), left: say(work.summary.left), author: { kind: "orchestrator", conversationId: "conversation_invoice-seat" }, updatedAt: at(4) } } : {}),
      assignments: loose.map(({ one, entry }) => ({ path: entry.path, conversationId: entry.conversationId!, engine: entry.engine, panePid: null, state: "delivered", error: null, at: at(since(one.from)) })),
    } as unknown as BoardTask);
  }
  return { tasks: [...tasks, ...board.tasks], pipelines: [...pipelines, ...board.pipelines], files: [...files, ...board.files] };
}
