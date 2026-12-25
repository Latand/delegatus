/*
 * The page «Needs you» is rendered on: the real Viewer over an invented
 * three-project board with every needs-you reason and several roles, answered
 * by an in-page fetch double. Since docs/design/legatus/build-plan.md, slice 4,
 * «Needs you» opens the Legatus column (`&legatus=` below answers its reads).
 * The dismissal route is answered the way the server records it, so a
 * question ticked in the report log and Undo survive the next poll here as
 * they do in production. All data is invented.
 *
 *   ?lang=uk|en           the interface language (uk by default)
 *   &seat=beside          the orchestrator seat open beside the board
 *   &overview=1           the Overview instead of the delegatus board
 *   &done=1               «Готово» pinned above the decisions and the report log (docs/design/done-section.md):
 *                         a visible change with its before/after, a deploy, a
 *                         publication, ten technical fixes, three without a PR,
 *                         an incident and an account limit
 *   &scenario=auto-resolve  docs/design/attention-auto-resolve.md: three asks
 *                         from seats since handed on, a deployer's question its
 *                         seat answers, a worker's question the seat escalated,
 *                         and a stage's own decision in a project with no seat
 *   &state=before         that scenario as it stood before Delegatus cleared
 *                         and routed it (after, by default)
 *   &chat=long            Legatus's chat holds twenty earlier exchanges before
 *                         its last ones, more than its seat shows at once
 *   &scenario=forms       docs/design/legatus/build-plan.md, slice 1: «Needs you»
 *   &stopped=long         the parked lanes have stood for days, so a card's
 *                         stopped age reads in days
 *   &alarm=               a blocked seat recovery on the delegatus seat and on Legatus's:
 *                         `unfinished` (the previous session did not end), `failed`
 *                         (no new session could start) or `recovered` (it answers
 *                         again, messages still lack a confirmation). Every
 *                         non-GET request the page makes is recorded in
 *                         `window.__fixtureWrites`, so a click's effect is read.
 *   &alarmSeat=           with `alarm=`: `project` or `legatus` keeps the alarm on
 *                         that one seat (default: both)
 *   &alarmCount=N         with `alarm=`: N messages wait or lack a confirmation
 *                         (default 2 waiting, 3 unconfirmed)
 *   &voice=1              the voice companion turned on in the settings, with no call made
 *   &wake=unconfirmed     with `legatus=`: the tick's last wake was sent and nobody confirmed it
 *   &agentAsk=1           an agent's `request_attention` as an earlier release recorded it: accepted
 *                         for this very view, whose move is still owed, once the page sets
 *                         `window.__fixtureRaise`. The record answers events
 *                         through the real state machine (`window.__fixtureAsk`)
 *   &legatusRotated=1     with `legatus=`: its seat took over from an earlier one,
 *                         has finished its run, asked a question in its report log
 *                         and reported under its own signature (slice 14a)
 *   &autonomy=            with `legatus=`: the installation switch the «How far Legatus
 *                         decides alone» block reads (`GET /api/operator/settings`):
 *                         `on`, `off` or `unread` (the read fails). Absent, the route
 *                         is not answered, as before
 *   &issuePolicy=         with `autonomy=on`: the issue-report policy (#4739), `on`,
 *                         `off` (default) or `unread`
 *   &answers=N            with `autonomy=`: N synthetic answers in Legatus's own log
 *                         (`GET /api/legatus/decisions`, 100 to a page; default 7;
 *                         `denied` answers 403, `unread` fails the read)
 *   &legatusSurface=      one surface of Legatus alone, beside the project's own:
 *                         `dock` the orchestrator dock, `feed` two messages another
 *                         conversation received, from Legatus and from an orchestrator
 *   &answered=list|empty|owner-only|failed|long
 *                         with `legatus=`: what «Answered for you» reads (slice 8):
 *                         seven decisions Legatus took (two after the deadline,
 *                         two without a memory line, one citing a retired rule,
 *                         one changed by the operator, one already the
 *                         operator's), none, the owner-only refusal,
 *                         a failed read, or `list` with a long card title and an
 *                         older page
 *   &changes=1            with `legatus=`: what Legatus changed, above that list
 *                         (docs/design/legatus/authority.md): a card, an account, a
 *                         limit, an undone setting and a refused reset. The second
 *                         one's undo answers that its value moved since
 *   &timer=running|soon|calm|twelve|extended|cancelled|operator-only|none
 *                         with `legatus=`: the answer timer of every waiting seat form
 *                         (slice 6), in the seat forms' order: `running` runs 50, 35
 *                         and 22 minutes (all accent, 22 the nearest), `soon` 14, 9
 *                         and 4 (warning, then danger: with `forms=4` Legatus's own
 *                         form is the third and opens at 4), `cancelled` keeps the
 *                         time left, `operator-only` leaves the answer to the
 *                         operator, `none` carries no timer; `calm` runs 41 and 52
 *                         minutes, `twelve` 12, `extended` 35 with 30 added
 *   &forms=N              holds N waiting decision forms (9 by default: four
 *                         task rounds and five of the seats' own), 631 finished
 *                         items wait in «Готово», two answered forms keep
 *                         failing to deliver, and every other wait has an
 *                         owner: the seats answer their workers and lanes
 *   &scenario=stops       with `legatus=empty`: six stopped lanes (a limit that resets
 *                         in three hours, a spent review budget, a stage's question,
 *                         a failed launch, a refused preparation, an unnamed stop),
 *                         two secret requests and one form; a lane hidden from
 *                         its card stays hidden across a reload, as the server keeps it
 *   &asks=none            with `scenario=stops`: no form and no request, five
 *                         stopped lanes alone, which no counter reads
 *   &asks=one             with `scenario=stops`: one form beside five stopped
 *                         lanes and no request; answering it takes it away
 */
import { applyAttentionEvent, offerStatusForDevice, returnControlIsLive, type AttentionEvent } from "@/lib/attention/machine";
import type { AttentionRequestV1 } from "@/lib/attention/types";
import { createRoot } from "react-dom/client";

import { ruleReports } from "@/lib/monitor/ruleReports";
import type { HeldDelivery } from "@/lib/accounts/migration/contracts";
import type { BoardTask } from "@/lib/tasks/types";
import { Viewer } from "@/components/Viewer";
import { TimelineItem } from "@/components/feed/timeline/Timeline";
import { OrchestratorDock } from "@/components/orchestrator/OrchestratorDock";
import { applyBoardMutations, type BoardMutationV1 } from "@/lib/board/mutations";
import type { DismissalSubjectRequest } from "@/lib/attention/dismissalTypes";
import type { DoneItemV1 } from "@/lib/done/types";
import type { PrototypeReviewNotice } from "@/lib/prototypeReview/types";
import { attentionSystemClears } from "@/lib/attention/reconcile";
import { conversationRouteKey, type AttentionEscalationMark } from "@/lib/attention/routeTypes";
import { stampAttentionRoutes, waitingRoundIds } from "@/lib/attention/routing";
import type { ReportLogEntry, ReportLogPage } from "@/lib/bridge/reportLog";
import { reportCardRefs } from "@/lib/bridge/reportCardRefs";
import type { Pipeline } from "@/lib/pipelines/types";
import type { SecretRequestView } from "@/lib/secretRequests/view";
import { secretTarget } from "@/lib/secretRequests/view";
import { RUNTIME_PLANE_ABSENT } from "@/lib/runtime/flags";
import type { FileEntry } from "@/lib/types";
import type { BoardProjectStateV1 } from "@/lib/view/types";
import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";

const params = new URLSearchParams(location.search);
const OVERVIEW = params.has("overview");
const RULES = params.has("rules");
const SEAT_BESIDE = params.get("seat") === "beside";
const LANG = params.get("lang") === "en" ? "en" : "uk";

/* A pinned clock, so every age on every frame reads the same. */
const now = Math.floor(Date.now() / 1000);
/* The driver writes its readings relative to this clock, so two runs commit the same file. */
(window as unknown as { __needsYouFixtureNow?: number }).__needsYouFixtureNow = now;
const iso = (secondsAgo: number) => new Date((now - secondsAgo) * 1_000).toISOString();
const MIN = 60;

const KEYS = { delegatus: "delegatus", shop: "shop-web", bot: "tg-bot" } as const;
const NAMES: Record<string, string> = { [KEYS.delegatus]: "delegatus", [KEYS.shop]: "shop-web", [KEYS.bot]: "tg-bot" };

let seq = 0;
const idOf = (path: string) => `conversation_${(path.split("/").pop() ?? "").replace(".jsonl", "")}`;
const files: FileEntry[] = [];
function conversation(project: string, title: string, over: Record<string, unknown> = {}): string {
  const path = `/repo/${NAMES[project]}-${++seq}.jsonl`;
  files.push({
    path, root: "claude-projects", name: path.split("/").pop(), project, title, engine: "claude", kind: "session",
    fmt: "claude", parent: null, mtime: now - 900, size: 2_048, activity: "idle", proc: null, pid: null, model: "claude-opus-5-5",
    pendingQuestion: null, waitingInput: null, conversationId: idOf(path), lastAgentWorkAt: (now - 900) * 1_000,
    ...over,
  } as unknown as FileEntry);
  return path;
}
const working = (ago: number) => ({ activity: "live", proc: "running", pid: 5_000 + seq, mtime: now - 20, lastTurn: { startedAt: (now - ago) * 1_000, endedAt: null }, lastAgentWorkAt: (now - 20) * 1_000 });
/* A worker a seat or a lane started carries its delegation depth; a seat is a root. */
const role = (roleId: string) => ({ durableLineage: { kind: "spawn", role: roleId, ...(roleId === "orchestrator" ? {} : { depth: 1 }), memberships: [] } });

const pipelines: Pipeline[] = [];
const STOPPED_LONG = params.get("stopped") === "long";
/* How long each parked lane has stood under `stopped=long`, in seconds. */
const STOPPED_FOR_SECONDS: Record<string, number> = { "lane-limit": 22 * 86_400 + 3_600, "lane-digest": 3 * 86_400 + 600 };
const kanbanRole = (roleId: string) => ({ roleId, engine: "claude", access: roleId === "reviewer" ? "read-only" : "read-write", promptScaffold: null });
interface Stage { id: string; state?: "passed" | "running" | "failed" | "needs_decision"; ago?: number; role?: string }
function lane(project: string, id: string, title: string, taskIds: string[], state: Pipeline["state"], stages: Stage[], over: Record<string, unknown> = {}): Pipeline {
  const runs: unknown[] = [];
  let cursor: unknown = null;
  const stood = STOPPED_LONG ? STOPPED_FOR_SECONDS[id] : undefined;
  for (const spec of stages) {
    if (!spec.state) continue;
    const ago = stood ?? spec.ago ?? 900;
    const agentPath = conversation(project, `${title} · ${spec.id}`, spec.state === "running" ? working(ago) : { mtime: now - ago, lastAgentWorkAt: (now - ago) * 1_000 });
    const failing = spec.state === "failed" || spec.state === "needs_decision";
    runs.push({ stageId: spec.id, attempts: [{
      n: 1, state: spec.state, startedAt: iso(ago + 300), completedAt: spec.state === "running" ? null : iso(ago), agentPath, conversationId: idOf(agentPath),
      activatedBy: null, effectiveRole: kanbanRole(spec.role ?? "builder"),
      verdict: failing ? { status: "fail", findings: ["Ліміт рахує приховані задачі; смуга зникає раніше, ніж заповнюється."] } : spec.state === "passed" ? { status: "pass", findings: [] } : null,
    }] });
    if (spec.state === "running" || spec.state === "needs_decision") cursor = { stageId: spec.id, state: spec.state, input: null, activatedBy: null };
  }
  const pipeline = {
    id, task: title, taskIds, project, repoDir: "/repo", worktreeDir: `/repo-${id}`, branch: `lane/${id}`, baseBranch: "main", baseRef: "main", lastPassedCommit: "",
    stages: stages.map((spec, index) => ({ id: spec.id, kind: "run", prompt: "", effectiveRole: kanbanRole(spec.role ?? "builder"), next: stages[index + 1]?.id ?? null })),
    runs, cursor, state, pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null, createdAt: iso(stood ? stood + 14_400 : 14_400), closedAt: state === "completed" ? iso(1_200) : null,
    ...over,
  } as unknown as Pipeline;
  pipelines.push(pipeline);
  return pipeline;
}

const tasks: Array<Record<string, unknown>> = [];
const assign = (path: string) => ({ path, conversationId: idOf(path), panePid: null, state: "delivered", error: null, at: iso(3_600), engine: "claude" });
const task = (project: string, id: string, status: string, text: string, over: Record<string, unknown> = {}) => {
  tasks.push({ id, project, status, text, placement: "unplaced", board: "shown", assignments: [], createdAt: iso(3 * 86_400), updatedAt: iso(3_600), revision: `r-${id}-1`, ...over });
};

/* ── delegatus (the board on screen): rows 1–4 ─────────────────────────── */
const D = KEYS.delegatus;
/* The seat's open questions in the report log: each is its own row, the
   seat's role on it, and resolving one here or in the log resolves both. */
const seatDelegatus = conversation(D, "Оркестратор", { ...role("orchestrator"), mtime: now - 300 });
const SEAT_ASKS = [
  { id: "report-weekend-digest", at: iso(26 * MIN), seq: 1_202, body: "Слати нічний дайджест і у вихідні?" },
  { id: "report-merge-order", at: iso(9 * MIN), seq: 1_204, body: "Що зливаємо першим: ліміт задач чи перемикання розмов?" },
];
/* Row 1: a builder's structured question. */
const ask = conversation(D, "Чип Чекають: 2–3 варіанти", {
  ...role("builder"), activity: "idle", mtime: now - 4 * MIN, lastAgentWorkAt: (now - 4 * MIN) * 1_000,
  pendingQuestion: { kind: "question", toolUseId: "toolu-ask-1", transcriptPath: "", pid: null, askedAt: iso(4 * MIN),
    questions: [{ question: "Злити #2246 зараз чи після ревʼю?", header: "Злиття #2246", multiSelect: false, options: [] }] },
});
if (params.has("memory")) {
  const subject = files.find((file) => file.path === ask)!;
  subject.pendingQuestion = null;
  subject.title = "Memory-limited build";
  subject.memoryKill = { at: iso(60), limitBytes: 15 * 2 ** 30, limit: "agent", fatal: true };
  subject.durableLineage = { kind: "spawn", role: "builder", parentConversationId: null, reviewsConversationId: null, memberships: [{ kind: "pipeline", containerId: "lane-memory", stageId: "build", role: "builder", slot: "stage", stageOrder: 0, round: null, parentConversationId: null }] };
}
/* Row 2, `permission`: a structured host's tool request, answered inline. */
const permission = conversation(D, "Аудит задач дошки", {
  ...role("reviewer"), ...working(900), mtime: now - 11 * MIN,
  pendingPermission: { id: "request-audit-1", tool: "Bash", command: "rm -rf .next", reason: null, reasonType: "safetyCheck", since: iso(11 * MIN) },
});
/* Row 3, `ask` ("Asks you"): an architect whose turn ended asking the
   operator in prose; the line is its own sentence. */
const EXPORT_ASK_GIST = "Лишити окремі пресети для кожного формату чи звести все в одну кнопку «Експорт» з розширеними параметрами?";
const prose = conversation(D, "Експорт звітів у CSV і PDF", {
  ...role("architect"), activity: "idle", mtime: now - 14 * MIN, lastAgentWorkAt: (now - 14 * MIN) * 1_000,
  lastTurn: { startedAt: (now - 22 * MIN) * 1_000, endedAt: (now - 14 * MIN) * 1_000 }, lastAssistantMessageAt: (now - 14 * MIN) * 1_000,
});
const proseFile = files.find((entry) => entry.path === prose)!;
proseFile.operatorAsk = { id: `ask:${proseFile.conversationId}:claude:msg-export-1`, messageAt: (now - 14 * MIN) * 1_000, gist: EXPORT_ASK_GIST };
(window as unknown as { __needsYouFixtureAsk?: { id: string; gist: string } }).__needsYouFixtureAsk = { id: proseFile.operatorAsk.id, gist: EXPORT_ASK_GIST };
task(D, "t-chip", "assigned", "Чип Чекають: 2–3 варіанти", { assignments: [assign(ask)], color: "amber", icon: "bell" });
task(D, "t-export", "assigned", "Експорт звітів у CSV і PDF", { assignments: [assign(prose)], color: "violet", icon: "file-search" });
task(D, "t-audit", "assigned", "Аудит задач дошки", { assignments: [assign(permission)], color: "sky", icon: "list-checks" });
/* Row 4, `lane-decision`. */
lane(D, "lane-limit", "Ліміт видимих задач", ["t-limit"], "needs_decision", [
  { id: "implement", state: "passed", ago: 3_000 }, { id: "review", state: "needs_decision", ago: 32 * MIN, role: "reviewer" },
]);
task(D, "t-limit", "assigned", "Ліміт видимих задач", { color: "violet", icon: "gauge" });
lane(D, "lane-switch", "Швидке перемикання розмов", ["t-switch"], "running", [
  { id: "implement", state: "passed", ago: 2_400 }, { id: "review", state: "running", ago: 420, role: "reviewer" },
]);
task(D, "t-switch", "assigned", "Швидке перемикання розмов", { color: "teal", icon: "zap" });
const voice = conversation(D, "Голосові повідомлення в композері", { ...role("builder"), ...working(1_300) });
task(D, "t-voice", "assigned", "Голосові повідомлення в композері", { assignments: [assign(voice)], color: "lime", icon: "mic" });
lane(D, "lane-favicon", "Favicon з емблемою Delegatus", ["t-favicon"], "completed", [
  { id: "implement", state: "passed", ago: 7_200 }, { id: "review", state: "passed", ago: 5_400, role: "reviewer" },
]);
task(D, "t-favicon", "done", "Favicon з емблемою Delegatus", { icon: "image" });
task(D, "t-tray", "inbox", "Прибрати порожній лоток прихованих", { updatedAt: iso(5 * 3_600) });
task(D, "t-quota", "inbox", "Витрачати квоту до скидання вікна", { updatedAt: iso(2 * 86_400) });
task(D, "t-digest-weekend", "inbox", "Нічний дайджест пропускає вихідні", { updatedAt: iso(86_400) });
task(D, "t-seat", "assigned", "Оркестратор delegatus", { assignments: [assign(seatDelegatus)], icon: "compass" });

/* ── shop-web: rows 5–6 ────────────────────────────────────────────────── */
const S = KEYS.shop;
/* Row 5, `decision`: the orchestrator's open bridge ask. */
const shopAsk = { id: "report-shop-limit", at: iso(60 * MIN), seq: 1_190, body: "Підняти ліміт вкладень до 100 МБ чи лишити 25?" };
const seatShop = conversation(S, "Оркестратор", { ...role("orchestrator"), mtime: now - 3_600, bridgeAsks: [shopAsk], bridgeAsk: shopAsk });
task(S, "t-shop-seat", "assigned", "Оркестратор shop-web", { assignments: [assign(seatShop)] });
/* Row 6, `plan`: an architect's plan approval. */
const plan = conversation(S, "Пошук по каталогу", {
  ...role("architect"), activity: "idle", mtime: now - 18 * MIN,
  pendingQuestion: { kind: "plan", toolUseId: "toolu-plan-1", transcriptPath: "", pid: null, askedAt: iso(18 * MIN), questions: [] },
});
task(S, "t-catalog", "assigned", "Пошук по каталогу", { assignments: [assign(plan)] });

/* ── tg-bot: rows 7–8 ──────────────────────────────────────────────────── */
const B = KEYS.bot;
/* Row 7, `lane-review`: the review budget spent on implement. */
lane(B, "lane-digest", "Щоденний дайджест", ["t-digest"], "needs_review", [
  { id: "implement", state: "passed", ago: 2 * 3_600 }, { id: "review", state: "failed", ago: 2 * 3_600 - 60, role: "reviewer" },
], { cursor: { stageId: "implement", state: "reviewing", input: null, activatedBy: null } });
task(B, "t-digest", "assigned", "Щоденний дайджест");
/* Row 8, `delivery`: a message held for 41 minutes, to a verifier. */
const owed = conversation(B, "Перевірка #88 на стейджі", { ...role("verifier"), ...working(3_000), stuckDelivery: { since: iso(41 * MIN), attempts: 2, state: "held" } });
task(B, "t-merge88", "assigned", "Мердж #88", { assignments: [assign(owed)] });

/* ── the report log beside delegatus's seat: two open questions (the two
   needs-you rows above), one the operator already resolved, and the rest of
   the log around them ── */
const seatFile = files.find((entry) => entry.path === seatDelegatus)!;
const REPORTS: Array<Omit<ReportLogEntry, "cards">> = [
  { seq: 1_204, at: iso(9 * MIN), class: "question", body: "Що зливаємо першим: ліміт задач чи перемикання розмов?" },
  { seq: 1_203, at: iso(20 * MIN), class: "review_verdict", body: "Ревʼю, раунд 2 на #2244: APPROVE. Ліміт смуг рахує лише показані задачі; одне P3 лишив як #2247." },
  { seq: 1_202, at: iso(26 * MIN), class: "blocked", body: "Слати нічний дайджест і у вихідні?" },
  { seq: 1_201, at: iso(70 * MIN), class: "question", body: "Лишити вебхук Telegram на старому домені до понеділка?" },
  { seq: 1_200, at: iso(95 * MIN), class: "status", body: "Три лейни працюють: перемикання розмов (ревʼю, раунд 1), голосові (білд), ліміт задач (чекає вашого рішення)." },
];
/* Operator-selected rules over the same board and existing report renderer. */
if (RULES) {
  SEAT_ASKS.splice(0, 1); // A daily digest is a routine report under the seat's mandate.
  const digest = REPORTS.find(row => row.seq === 1202)!;
  digest.class = "completed";
  digest.body = "t-digest-weekend Нічний дайджест завершено. Розклад застосував оркестратор.";
  for (const id of ["lane-limit", "lane-digest"]) {
    const lane = pipelines.find(row => row.id === id)!;
    lane.state = "completed";
    lane.cursor = null;
    lane.closedAt = iso(900);
    lane.lastPassedCommit = "b".repeat(40);
    lane.stages.find(stage => stage.id === "review")!.onFail = { to: "implement", maxRounds: 1, onExhausted: "advance" };
    const review = lane.runs.find(run => run.stageId === "review")!.attempts[0]!;
    review.state = "failed";
    review.budgetSpent = true;
    const fix = lane.runs.find(run => run.stageId === "implement")!.attempts[0]!;
    fix.activatedBy = { stageId: "review", attempt: review.n, edge: "fail", budgetSpent: true };
    lane.merge = { state: "merged", prNumber: id === "lane-limit" ? 2244 : 88, mergedAt: iso(900), updatedAt: iso(900) } as Pipeline["merge"];
    tasks.find(task => task.id === lane.taskIds[0])!.status = "done";
  }
  files.find(file => file.path === owed)!.stuckDelivery!.origin = { kind: "agent", conversationId: "conversation_seat", role: "orchestrator", project: B };
  const by = { kind: "manager" as const, conversationId: seatFile.conversationId!, role: "orchestrator" };
  const question = REPORTS.find(row => row.seq === 1201)!;
  const rows = ruleReports({ project: D, seatConversationId: seatFile.conversationId!, tasks: tasks as unknown as BoardTask[], pipelines,
    deliveries: [{ id: "fixture-final-non-delivery", conversationId: idOf(voice), state: "failed", command: { origin: { kind: "agent" } }, error: "target retired" } as HeldDelivery],
    bridgeLog: { reports: [{ ...question, id: "fixture-resolved-question", project: D, origin: by, targetSeatConversationId: seatFile.conversationId! }],
      resolvedAsks: [{ seq: question.seq, at: iso(64 * MIN), by }] },
    maintenance: [], dismissals: [], locale: LANG, at: iso(0), deliveryProject: () => D, deliveryLost: () => true });
  REPORTS.unshift(...rows.map((row, index) => ({ seq: 1205 + index, at: row.at!, class: row.class!, body: row.body! })));
}
const resolvedQuestions = new Map<number, string>([[1_201, iso(64 * MIN)]]);
const knownCards = new Map<string, "task" | "pipeline">([...tasks.map((row) => [String(row.id), "task"] as const), ...pipelines.map((row) => [row.id, "pipeline"] as const)]);
function reportPage(): ReportLogPage {
  const open = (seatFile.bridgeAsks ?? []).map((entry) => entry.seq!).filter((seq) => !resolvedQuestions.has(seq));
  return {
    ok: true, project: D, bridgeReports: true, github: "example/delegatus",
    revision: `fixture:${open.join(",")}:${[...resolvedQuestions.keys()].join(",")}`,
    entries: REPORTS.map((entry) => ({ ...entry, cards: reportCardRefs(entry.body, knownCards) })), nextBefore: null,
    questions: { open, resolved: [...resolvedQuestions].map(([seq, at]) => ({ seq, at })) },
  };
}
seatFile.bridgeAsks = SEAT_ASKS;
seatFile.bridgeAsk = SEAT_ASKS.at(-1)!;
/* The operator last looked at the log before the two newest entries. */
try { localStorage.setItem(`llvReportLogSeen:${D}`, "1202"); } catch { /* private mode */ }

const seats: Record<string, string> = { [D]: seatDelegatus, [S]: seatShop };

/* ── ?scenario=auto-resolve (docs/design/attention-auto-resolve.md) ───────
   The 11:18Z panel's shape over the same board: asks from seats since handed
   on, a deployer's question its seat can answer, a question the seat
   escalated, and a stage's decision in a project with no seat. «After» runs
   the server's own pure rules over it: the clears Delegatus writes and the
   routes `/api/files` stamps. */
const AUTO = params.get("scenario") === "auto-resolve";
const AUTO_AFTER = params.get("state") !== "before";
const say = (uk: string, en: string) => (LANG === "en" ? en : uk);
const AUTO_IDS: Record<string, string> = {};
/* Seats handed on draw no tile (#1841): the seat record lists them. */
const AUTO_RETIRED_PATHS: string[] = [];
if (AUTO) {
  const asked = (path: string, id: string, gist: string, ago: number) => {
    const entry = files.find((file) => file.path === path)!;
    entry.lastTurn = { startedAt: (now - ago - 300) * 1_000, endedAt: (now - ago) * 1_000 } as FileEntry["lastTurn"];
    entry.lastAssistantMessageAt = (now - ago) * 1_000;
    entry.operatorAsk = { id, messageAt: (now - ago) * 1_000, gist };
    return entry;
  };
  /* Three seats this project had before its current one: each ended on a
     question to the operator, and each was handed on since. */
  const retired = [
    say("Чи переносити нічні звіти на 08:00?", "Move the nightly reports to 08:00?"),
    say("Закривати старі лейни після злиття автоматично?", "Close old lanes automatically after a merge?"),
    say("Залишити старий вебхук до понеділка?", "Keep the old webhook until Monday?"),
  ].map((gist, index) => {
    const path = conversation(D, say(`Оркестратор, попередній ${index + 1}`, `Orchestrator, previous ${index + 1}`), { ...role("orchestrator"), proc: "done", mtime: now - (6 + index) * 3_600 });
    const entry = asked(path, `ask:retired-${index + 1}`, gist, (6 + index) * 3_600);
    AUTO_RETIRED_PATHS.push(path);
    return entry.conversationId!;
  });
  AUTO_IDS.retired = retired.join(",");
  /* A session the operator started, whose prose ask they have since answered
     in the conversation: its card keeps the reason, cleared, with Undo. */
  /* The operator's own session: a root, no delegation depth. */
  const replied = conversation(D, say("Звіт про продажі за вересень", "September sales report"), { durableLineage: { kind: "spawn", role: "builder", memberships: [] } });
  AUTO_IDS.replied = asked(replied, "ask:analyst-september", say("Рахувати повернення в цьому звіті чи окремо?", "Count returns in this report or separately?"), 50 * MIN).conversationId!;
  task(D, "t-september", "assigned", say("Звіт про продажі за вересень", "September sales report"), { assignments: [assign(replied)], icon: "chart-column" });
  /* A deployer the seat spawned asks the operator what its seat can decide. */
  const deployer = conversation(D, say("Викатка релізу 1.9", "Roll out release 1.9"), {
    durableLineage: { kind: "spawn", role: "deployer", depth: 1, parentConversationId: idOf(seatDelegatus), reviewsConversationId: null, memberships: [] },
  });
  AUTO_IDS.deployer = asked(deployer, "ask:deployer-rollout", say("Викочувати 1.9 зараз, поки черга порожня, чи чекати вечора?", "Roll 1.9 out now while the queue is empty, or wait for the evening?"), 12 * MIN).operatorAsk!.id;
  task(D, "t-rollout", "assigned", say("Викатка релізу 1.9", "Roll out release 1.9"), { assignments: [assign(deployer)], icon: "rocket" });
  /* shop-web: a builder's question its seat could not decide: it asked the
     operator in a decision form on the task and escalated the wait to it. */
  const builder = conversation(S, say("Оплата частинами", "Pay in instalments"), {
    durableLineage: { kind: "spawn", role: "builder", depth: 1, parentConversationId: idOf(seatShop), reviewsConversationId: null, memberships: [] },
  });
  AUTO_IDS.escalated = asked(builder, "ask:builder-instalments", say("Яким провайдером розстрочки користуватися?", "Which instalment provider should I use?"), 40 * MIN).operatorAsk!.id;
  AUTO_IDS.escalationRound = "round-instalments";
  task(S, "t-instalments", "assigned", say("Оплата частинами", "Pay in instalments"), { assignments: [assign(builder)], icon: "credit-card",
    /* The seat's decision form, published when it escalated. */
    ...(AUTO_AFTER ? { prototypeReview: { latestReviewId: AUTO_IDS.escalationRound, waitingReviewId: AUTO_IDS.escalationRound, rounds: 1, createdAt: iso(5 * MIN), asks: "questions",
      title: say("Провайдер розстрочки: банк-партнер чи швидший сервіс?", "Instalment provider: the partner bank or the faster service?") } } : {}) });
  /* tg-bot has no seat: a diagnose stage reported its own question in its summary. */
  const diagnose = lane(B, "lane-diagnose", say("Чекають на вас: що знімати автоматично", "Waiting for you: what clears on its own"), ["t-diagnose"], "needs_decision", [
    { id: "diagnose", state: "needs_decision", ago: 25 * MIN, role: "researcher" },
  ], { stateDetail: "stage verdict: needs_decision" });
  const attempt = diagnose.runs[0]!.attempts[0]!;
  attempt.verdict = { status: "needs_decision" };
  attempt.report = {
    seq: 1, at: iso(25 * MIN), actor: { kind: "agent", conversationId: attempt.conversationId, role: "researcher" }, verdict: { status: "needs_decision" },
    summary: say("Знімати рядки, які сервер довів завершеними, автоматично (з Undo) чи лише позначати їх? Рекомендую знімати.",
      "Clear rows the server proved settled on their own (with Undo), or only mark them? I recommend clearing them."),
    provenance: { state: "complete", head: null, branch: "lane/diagnose", uncommitted: [], pullRequest: null, outputs: [] }, calls: 1,
  } as unknown as typeof attempt.report;
  task(B, "t-diagnose", "assigned", say("Чекають на вас: що знімати автоматично", "Waiting for you: what clears on its own"), { icon: "search" });

  if (AUTO_AFTER) {
    /* What the reconciliation proves and writes, on the board's own clock. */
    const retiredSeats = new Set(retired);
    const operatorWroteAt = new Map([[AUTO_IDS.replied!, (now - 20 * MIN) * 1_000]]);
    for (const clear of attentionSystemClears(files, now, { canonicalConversationId: (id) => id, retiredSeats, operatorWroteAt, pipeline: (id) => pipelines.find((row) => row.id === id) ?? null })) {
      const entry = files.find((file) => file.path === clear.path)!;
      entry.attentionDismissal = { at: iso(2 * MIN), by: { kind: "system", rule: clear.rule }, reasonId: clear.reasonId };
    }
    /* What `/api/files` stamps: each project's seat and the one escalation,
       which names the waiting decision round and no question of its own. */
    const escalation: AttentionEscalationMark = {
      key: conversationRouteKey(AUTO_IDS.escalated), at: iso(5 * MIN), seat: idOf(seatShop), taskId: "t-instalments", reviewId: AUTO_IDS.escalationRound,
    };
    const waiting = waitingRoundIds(tasks as unknown as BoardTask[]);
    const seatIds = new Set([...Object.values(seats).map(idOf), ...retired]);
    stampAttentionRoutes(files, pipelines, now, {
      seatFor: (project) => (seats[project] ? idOf(seats[project]!) : null),
      canonicalProject: (project) => project,
      isSeatConversation: (id) => seatIds.has(id),
      escalation: (key) => (key === escalation.key ? escalation : null),
      formWaiting: (reviewId) => waiting.has(reviewId),
    });
  }
}
(window as unknown as { __needsYouAutoResolve?: Record<string, string> }).__needsYouAutoResolve = AUTO_IDS;

if (params.get("scenario") === "launch-clears") {
  setKanbanCardsOpenByDefault(true);
  files.splice(0); pipelines.splice(0); tasks.splice(0);
  for (const settlement of ["done", "relaunched"] as const) {
    const launchId = `launch-${settlement}`;
    const launchPath = `spawn:${launchId}`;
    conversation(D, LANG === "en" ? `Failed launch: ${settlement}` : `Невдалий запуск: ${settlement === "done" ? "задачу завершено" : "нове призначення"}`, {
      path: launchPath, conversationId: `conversation_${launchId}`, spawn: { state: "failed", admittedAt: (now - 300) * 1000, error: "Fixture launch failed" },
    });
    task(D, `t-${launchId}`, settlement === "done" ? "done" : "assigned", LANG === "en" ? `Launch ${settlement}` : settlement === "done" ? "Задачу запуску завершено" : "Запуск замінено", {
      assignments: [{ ...assign(launchPath), launchId, conversationId: `conversation_${launchId}`, at: iso(300), state: "failed" },
        ...(settlement === "relaunched" ? [{ ...assign("/repo/later.jsonl"), launchId: "launch-later", at: iso(60) }] : [])],
    });
  }
  for (const clear of attentionSystemClears(files, now, { canonicalConversationId: id => id, retiredSeats: new Set(), operatorWroteAt: new Map(), pipeline: () => null, tasks: tasks as unknown as BoardTask[] })) {
    const entry = files.find(file => file.path === clear.path)!;
    entry.attentionDismissal = { at: iso(30), by: { kind: "system", rule: clear.rule }, reasonId: clear.reasonId,
      cleared: { reason: clear.reason, raisedAt: clear.raisedAt, title: clear.title, project: clear.project } };
    // Render the retained snapshot on a later generation of the same
    // conversation, after the placeholder stopped raising its launch reason.
    entry.path = `/repo/${entry.conversationId}.jsonl`;
    delete entry.spawn;
    for (const task of tasks as unknown as BoardTask[]) for (const assignment of task.assignments) {
      if (assignment.conversationId === entry.conversationId) { assignment.path = entry.path; assignment.state = "linked"; }
    }
  }
}

/* ── ?scenario=forms (docs/design/legatus/build-plan.md, slice 1) ─────────
   «Needs you» counts the decision forms that wait. The board stays as busy as
   it is; every other wait has an owner: delegatus and shop-web have seats,
   which `/api/files` routes their workers' and lanes' waits to, and tg-bot's
   lane is back at work. */
const FORMS = params.get("scenario") === "forms" ? Math.max(0, Math.floor(Number(params.get("forms") ?? "9")) || 0) : null;
const seatDecisions: PrototypeReviewNotice[] = [];
if (FORMS !== null) {
  const digest = pipelines.find((row) => row.id === "lane-digest")!;
  digest.state = "running";
  digest.cursor = { stageId: "implement", state: "running", input: null, activatedBy: null };
  /* A worker the delegatus seat started asks; its seat answers it first. */
  const seatWorker = conversation(D, say("Повтори вебхуків з jitter", "Webhook retries with jitter"), {
    durableLineage: { kind: "spawn", role: "builder", depth: 1, parentConversationId: idOf(seatDelegatus), reviewsConversationId: null, memberships: [] },
    activity: "idle", mtime: now - 6 * MIN,
    pendingQuestion: { kind: "question", toolUseId: "toolu-retry-1", transcriptPath: "", pid: null, askedAt: iso(6 * MIN),
      questions: [{ question: say("Скільки спроб до відмови: 5 чи 8?", "How many attempts before giving up: 5 or 8?"), header: say("Спроби", "Attempts"), multiSelect: false, options: [] }] },
  });
  task(D, "t-retry", "assigned", say("Повтори вебхуків з jitter", "Webhook retries with jitter"), { assignments: [assign(seatWorker)], icon: "refresh-cw" });
  const seatIds = new Set(Object.values(seats).map(idOf));
  stampAttentionRoutes(files, pipelines, now, {
    seatFor: (project) => (seats[project] ? idOf(seats[project]!) : null),
    canonicalProject: (project) => project,
    isSeatConversation: (id) => seatIds.has(id),
    escalation: () => null,
    formWaiting: () => false,
  });
  /* The forms: a task's round lands on its card; a seat's own question has no task. */
  const TEMPLATES: Array<{ project: string; seat: boolean; questions?: boolean; ago: number; uk: string; en: string }> = [
    { project: D, seat: false, ago: 11 * 86_400, uk: "Чип «Потрібні ви»: два чи три варіанти", en: "The «Needs you» chip: two or three variants" },
    { project: D, seat: true, questions: true, ago: 12 * 86_400, uk: "Слати нічний дайджест і у вихідні?", en: "Send the nightly digest at weekends too?" },
    { project: S, seat: false, questions: true, ago: 10.5 * 86_400, uk: "Пошук по каталогу: питання перед роботою", en: "Catalogue search: questions before work" },
    { project: D, seat: true, ago: 13 * 86_400, uk: "Що зливаємо першим: ліміт задач чи перемикання розмов?", en: "Which merges first: the task limit or conversation switching?" },
    { project: S, seat: true, ago: 11.5 * 86_400, uk: "Підняти ліміт вкладень до 100 МБ чи лишити 25?", en: "Raise the attachment limit to 100 MB or keep 25?" },
    { project: B, seat: false, ago: 14 * 86_400, uk: "Щоденний дайджест: макет повідомлення", en: "Daily digest: message layout" },
    { project: D, seat: true, questions: true, ago: 2 * 3_600, uk: "Запасний акаунт до скидання ліміту основного?", en: "Use the backup account until the main one's limit resets?" },
    { project: D, seat: false, ago: 40 * MIN, uk: "Експорт звітів у CSV і PDF: одна кнопка чи пресети", en: "Report export to CSV and PDF: one button or presets" },
    { project: S, seat: true, ago: 12 * MIN, uk: "Яким провайдером розстрочки користуватися?", en: "Which instalment provider should we use?" },
    { project: D, seat: false, questions: true, ago: 3 * 86_400, uk: "Голосові повідомлення в композері: тривалість і ліміти запису", en: "Voice messages in the composer: recording length and limits" },
    { project: B, seat: false, ago: 5 * 3_600, uk: "Нагадування в боті: о котрій слати вранці", en: "Bot reminders: what time to send in the morning" },
    { project: S, seat: true, ago: 26 * MIN, uk: "Повернення коштів: автоматично до 500 грн чи все вручну?", en: "Refunds: automatic up to 500 UAH, or all by hand?" },
    { project: D, seat: true, ago: 7 * 3_600, uk: "Закривати старі лейни після злиття автоматично?", en: "Close old lanes automatically after a merge?" },
    { project: S, seat: false, ago: 2 * 86_400, uk: "Картка товару: фото зліва чи зверху на телефоні", en: "Product card: photo on the left or on top on the phone" },
    { project: D, seat: false, ago: 9 * 3_600, uk: "Фавікон з емблемою Delegatus: світлий чи темний фон", en: "Favicon with the Delegatus emblem: light or dark background" },
    { project: B, seat: false, questions: true, ago: 30 * 3_600, uk: "Команда /status: що показувати користувачу без прав адміністратора", en: "The /status command: what a user without admin rights sees" },
    { project: D, seat: true, ago: 50 * MIN, uk: "Залишити старий вебхук Telegram до понеділка?", en: "Keep the old Telegram webhook until Monday?" },
    { project: S, seat: true, questions: true, ago: 4 * 3_600, uk: "Знижка на перше замовлення: 5 % чи доставка безкоштовно?", en: "First-order discount: 5 % or free delivery?" },
  ];
  for (let index = 0; index < FORMS; index += 1) {
    const template = TEMPLATES[index % TEMPLATES.length]!;
    const round = index >= TEMPLATES.length ? Math.floor(index / TEMPLATES.length) + 1 : 1;
    const title = round > 1 ? say(`${template.uk} · раунд ${round}`, `${template.en} · round ${round}`) : say(template.uk, template.en);
    const reviewId = `pr_form_${index + 1}`;
    const createdAt = iso(template.ago - index * 7);
    if (template.seat) {
      seatDecisions.push({ id: `prototype:${reviewId}`, project: template.project, taskId: null, reviewId, title, createdAt,
        ...(template.questions ? { asks: "questions" as const } : {}), source: { conversationId: idOf(seats[template.project]!) },
        target: { kind: "seat-decision", project: template.project, reviewId } });
    } else {
      task(template.project, `t-form-${index + 1}`, "assigned", title, { icon: "layout-template",
        prototypeReview: { latestReviewId: reviewId, waitingReviewId: reviewId, rounds: round, createdAt, title, ...(template.questions ? { asks: "questions" } : {}) } });
    }
  }
  /* Two answers the operator already gave whose delivery keeps failing: a
     seat's question and a task's only round. They stay as their records in
     the Decisions column, where Retry lives, and count in no state. */
  const stuckAt = iso(3 * 3_600);
  const seatTitle = say("Перенести реліз на четвер?", "Move the release to Thursday?");
  seatDecisions.push({ id: "prototype:pr_stuck_seat", project: D, taskId: null, reviewId: "pr_stuck_seat", title: seatTitle, createdAt: iso(4 * 3_600),
    undelivered: true, asks: "questions", source: { conversationId: idOf(seats[D]!) }, target: { kind: "seat-decision", project: D, reviewId: "pr_stuck_seat" } });
  const taskTitle = say("Тема листа-нагадування: два варіанти", "Reminder email subject: two variants");
  task(S, "t-stuck", "assigned", taskTitle, { icon: "layout-template",
    prototypeReview: { latestReviewId: "pr_stuck_task", waitingReviewId: null, rounds: 1, createdAt: iso(4 * 3_600), title: taskTitle,
      undelivered: [{ reviewId: "pr_stuck_task", title: taskTitle, at: stuckAt }],
      decision: { chosen: [{ number: 1, name: say("Коротка", "Short") }], comment: "", at: stuckAt, delivery: "failed", phase: "attention" } } });
}

/* ── ?legatus=not-started|empty|normal|busy|incident|member (docs/design/legatus/build-plan.md, slice 4) ──
   The Legatus screen over the same board: its seat (none before it is
   started, nor in `member`, a workspace member's read), its own forms beside the projects' (`scenario=forms&forms=N` adds
   theirs), every orchestrator on this machine and on two linked ones, and the
   machine's load (above the 75–85 % band in `incident`, which also carries one
   open incident with the form that blocks it). Every route below answers only in this mode, so the other
   frames of this fixture stay as they were. */
const LEGATUS_STATE = params.get("legatus");
const LEGATUS_KEY = "legatus:fixture-install";
NAMES[LEGATUS_KEY] = "legatus";
/* A running Legatus is in a turn in every state that has a seat, with its context read, so the
   seat says what the operator asks of it («is it working?») on both surfaces. */
const legatusSeat = LEGATUS_STATE && LEGATUS_STATE !== "not-started" && LEGATUS_STATE !== "member"
  ? conversation(LEGATUS_KEY, "Legatus", { engine: "codex", model: "gpt-6.2-sol", ...working(LEGATUS_STATE === "empty" ? 40 : 95),
    ctx: { usedTokens: 310_000, windowTokens: 1_000_000, pct: 31, confidence: "exact" } })
  : null;
if (legatusSeat) seats[LEGATUS_KEY] = legatusSeat;
const LEGATUS_ROTATED = params.has("legatusRotated") && Boolean(legatusSeat);
const LEGATUS_BEFORE = "conversation_legatus-before";
if (LEGATUS_ROTATED) {
  const entry = files.find((file) => file.path === legatusSeat)!;
  const ask = { id: "report-legatus-hold", at: iso(5 * MIN), seq: 1_301, body: say("Тримати нічний деплой, доки пам’ять вище цілі?", "Hold the night deploy while memory is above the target?") };
  Object.assign(entry, { activity: "idle", proc: "done", pid: null, mtime: now - 600, lastTurn: { startedAt: (now - 900) * 1_000, endedAt: (now - 600) * 1_000 }, bridgeAsks: [ask], bridgeAsk: ask });
}
/* Legatus's own report log, signed by its seat. */
function legatusReportPage(): ReportLogPage {
  const asks = files.find((file) => file.path === legatusSeat)?.bridgeAsks ?? [];
  const author = { kind: "manager" as const, conversationId: idOf(legatusSeat!), role: "orchestrator" };
  return {
    ok: true, project: LEGATUS_KEY, bridgeReports: true, github: "example/delegatus", revision: "legatus:1",
    entries: [
      { seq: 1_301, at: iso(5 * MIN), class: "question", body: asks[0]?.body ?? "", author, cards: [] },
      { seq: 1_300, at: iso(40 * MIN), class: "status", body: say("Чергу розподілено між трьома машинами.", "The queue is spread across three machines."), author, cards: [] },
    ],
    nextBefore: null, questions: { open: asks.map((entry) => entry.seq!), resolved: [] },
  };
}
if (legatusSeat && LEGATUS_STATE !== "empty") {
  const own = LEGATUS_STATE === "busy" || LEGATUS_STATE === "incident"
    ? [{ ago: 3 * MIN, uk: "Відкотити реліз на 1.41.3?", en: "Roll the release back to 1.41.3?" }, { ago: 48 * MIN, uk: "Перевести shop-web на запасний акаунт до ночі?", en: "Move shop-web to the backup account until tonight?" }]
    : [{ ago: 8 * MIN, uk: "Дозволити оркестратору delegatus злити два лейни підряд?", en: "Let the delegatus orchestrator merge two lanes in a row?" }];
  own.forEach((form, index) => {
    const reviewId = `pr_legatus_${index + 1}`;
    seatDecisions.push({ id: `prototype:${reviewId}`, project: LEGATUS_KEY, taskId: null, reviewId, title: say(form.uk, form.en), createdAt: iso(form.ago),
      asks: "questions", source: { conversationId: idOf(legatusSeat) }, target: { kind: "seat-decision", project: LEGATUS_KEY, reviewId } });
  });
}
const REMOTE_MACHINES = { work: { label: say("робочий сервер", "work server"), install: "install-work", url: "https://work.example.test/" }, staging: { label: "staging", install: "install-staging", url: null } } as const;
const remoteCard = (project: string, machine: keyof typeof REMOTE_MACHINES, state: "working" | "waiting" | "done", engine = "codex", ago = 20 * MIN) => ({
  project, conversationId: null, path: null, engine, model: engine === "codex" ? "gpt-6.2-sol" : "claude-opus-5-5", remote: true,
  machine: REMOTE_MACHINES[machine].label, install: REMOTE_MACHINES[machine].install, state, url: REMOTE_MACHINES[machine].url, at: (now - ago) * 1_000,
});
/* ── &answered= (docs/design/legatus/build-plan.md, slice 8): what «Answered for you» reads. ── */
const ANSWERED = params.get("answered");
const answeredId = (n: number) => `pr_${n.toString(16).padStart(32, "0")}`;
/* The answers «Change» offers on the newest row's form. */
const answeredOptions = () => [{ label: say("Сьогодні ввечері", "Tonight"), recommended: true }, { label: say("Завтра вранці", "Tomorrow morning") }, { label: say("Після вихідних", "After the weekend") }];
/* The operator's saved revision, which the log's next read reports as that row's current choice. */
let answeredChange: { reviewId: string; current: unknown } | null = null;
function answeredRows() {
  const legatus = { kind: "legatus", conversationId: "conversation_legatus" };
  const row = (n: number, ago: number, project: string, taskTitle: string | null, subject: string, labels: string[], over: Record<string, unknown> = {}) => ({
    id: answeredId(n), reviewId: answeredId(n), at: iso(ago), project, taskId: taskTitle ? `task-answered-${n}` : null, ...(taskTitle ? { taskTitle } : {}),
    subject, decidedBy: legatus, chosen: [{ questionId: "q", question: subject, labels, recommended: true }], ...over,
  });
  const rows = [
    row(6, 12 * MIN, KEYS.shop, say("Перенести оплату на новий шлюз", "Move checkout to the new gateway"), say("Коли вмикати новий шлюз?", "When should the new gateway go live?"), [say("Сьогодні ввечері", "Tonight")],
      { afterDeadline: true, decidedBy: { ...legatus, via: "deadline" } }),
    row(5, 55 * MIN, KEYS.delegatus, null, say("Злити два лейни підряд?", "Merge two lanes in a row?"), [say("Так, по черзі", "Yes, one after the other")],
      { rule: { id: "r_fixture_1", text: say("Зливати зелені пакети без окремого питання.", "Merge green batches without a separate question."), at: iso(9 * 24 * 60 * MIN), state: "active" } }),
    row(4, 3 * 60 * MIN, KEYS.bot, say("Відповіді бота в групах", "Bot replies in groups"), say("Де бот відповідає?", "Where does the bot answer?"), [say("Лише в особистих", "Direct messages only")],
      { current: { author: "operator", at: iso(2 * 60 * MIN), chosen: [{ questionId: "q", labels: [say("Усюди", "Everywhere")] }] },
        rule: { id: "r_fixture_3", text: say("Бот мовчить у групах без згадки.", "The bot stays quiet in groups unless mentioned."), at: iso(20 * 24 * 60 * MIN), state: "active" } }),
    row(3, 26 * 60 * MIN, KEYS.shop, say("Нічний деплой", "Night deploy"), say("Тримати нічний деплой?", "Hold the night deploy?"), [say("Тримати", "Hold")],
      { afterDeadline: true, decidedBy: { ...legatus, via: "deadline" }, chosen: [{ questionId: "q", question: "", labels: [say("Тримати", "Hold")], recommended: false }] }),
    row(2, 2 * 24 * 60 * MIN, KEYS.delegatus, say("Оновлення залежностей", "Dependency updates"), say("Які поверхні перевіряти?", "Which surfaces to check?"), [say("Комп’ютер", "Desktop"), say("Телефон", "Phone")],
      { mine: { at: iso(30 * 60 * MIN), by: { kind: "operator" } },
        rule: { id: "r_fixture_4", text: say("Залежності перевіряти на обох поверхнях.", "Check dependency updates on both surfaces."), at: iso(14 * 24 * 60 * MIN), state: "active" } }),
    row(1, 4 * 24 * 60 * MIN, KEYS.bot, say("Ротація ключів API для бота та адмін-панелі з новим сховищем секретів", "Rotate the API keys for the bot and the admin panel into the new secret store"),
      say("Ротувати ключі зараз чи після релізу?", "Rotate the keys now or after the release?"), [say("Після релізу", "After the release")],
      { rule: { id: "r_fixture_2", text: say("Не чіпати секрети під час релізу.", "Leave secrets alone during a release."), at: iso(40 * 24 * 60 * MIN), state: "archived" } }),
    row(0, 6 * 24 * 60 * MIN, KEYS.shop, say("Знижки до свят", "Holiday discounts"), say("Яку знижку показати?", "Which discount to show?"), [say("10 %", "10 %")],
      { rule: { id: "r_fixture_5", text: say("Знижки не вищі за 10 % без власника.", "No discount above 10 % without the owner."), at: iso(30 * 24 * 60 * MIN), state: "active" } }),
  ];
  return rows.map((entry) => entry.reviewId === answeredChange?.reviewId ? { ...entry, current: answeredChange.current } : entry);
}
/* ── &changes= (docs/design/legatus/authority.md): what Legatus wrote on its own authority. ── */
const CHANGES = params.get("changes") !== null;
const changeId = (n: number) => `chg_${n.toString(16).padStart(40, "0")}`;
let changeUndone = false;
function legatusChangeRows() {
  const row = (n: number, ago: number, project: string | null, subject: Record<string, unknown>, reason: string, before: unknown, after: unknown, over: Record<string, unknown> = {}) => ({
    id: changeId(n), at: iso(ago), author: "legatus", phase: "accepted", project, projects: project ? [project] : [], tool: "fixture", action: null, subject, reason, before, after, outcome: null, undo: "ready", undoneAt: null, undoneBy: null, ...over });
  return [
    row(5, 6 * MIN, KEYS.shop, { kind: "task", id: "task-1" }, say("Оплата стоїть третій день, а реліз у п’ятницю.", "Checkout has waited three days and the release is on Friday."),
      { text: say("Перевірити оплату", "Check checkout"), priority: null }, { text: say("Перевірити оплату на новому шлюзі", "Check checkout on the new gateway"), priority: "high" },
      changeUndone ? { undo: "undone", undoneAt: iso(0), undoneBy: "operator" } : {}),
    row(4, 40 * MIN, null, { kind: "account", engine: "codex", accountId: "account-a" }, say("Тижневий ліміт вичерпано, повернеться в понеділок.", "Its weekly limit is spent until Monday."), { inUse: true }, { inUse: false }),
    row(3, 3 * 60 * MIN, KEYS.bot, { kind: "worker-limit", project: KEYS.bot }, say("Черга перевірок виросла до дванадцяти.", "The review queue grew to twelve."), { value: 3 }, { value: 5 }),
    // One call over two projects.
    row(2, 5 * 60 * MIN, null, { kind: "archive", conversations: [] }, say("Ці агенти закінчили роботу минулого тижня.", "These agents finished last week."), { archived: [] }, { archived: ["one.jsonl", "two.jsonl"] }, { projects: [KEYS.delegatus, KEYS.shop], undo: "undone", undoneAt: iso(4 * 60 * MIN), undoneBy: "legatus" }),
    row(1, 26 * 60 * MIN, null, { kind: "reset-credit", accountId: "account-b" }, say("Робота стояла без вільного акаунта.", "Work stood still with no free account."), null, null, { phase: "refused", undo: "none" }),
  ];
}
function answeredPage(before: string | null): { status: number; body: unknown } {
  if (ANSWERED === "owner-only") return { status: 403, body: { error: "operator_only", message: "only the operator may read Legatus decisions" } };
  if (ANSWERED === "failed") return { status: 503, body: { error: "unavailable" } };
  if (ANSWERED === "empty") return { status: 200, body: { decisions: [], nextBefore: null } };
  const rows = answeredRows();
  if (ANSWERED === "long") return before ? { status: 200, body: { decisions: rows.slice(4), nextBefore: null } }
    : { status: 200, body: { decisions: rows.slice(0, 4), nextBefore: `${rows[3]!.at}/${rows[3]!.reviewId}` } };
  return { status: 200, body: { decisions: rows, nextBefore: null } };
}

/* ?legatus=order: eight seats on this machine and one on a linked one, to show the grid's order. Minutes
   between wakes (null: the tick is off) and when each last worked, in minutes ago. Two seats share
   five minutes, three have the tick off, and the remote seat publishes only its activity. */
const ORDER_STATE = LEGATUS_STATE === "order";
const ORDER_SEATS: Array<{ project: string; every: number | null; ago: number }> = [
  { project: "ledger", every: 60, ago: 180 }, { project: "forge-api", every: 5, ago: 40 }, { project: "billing", every: null, ago: 10 },
  { project: "atlas-docs", every: 30, ago: 700 }, { project: "search-index", every: null, ago: 300 }, { project: "notes-sync", every: null, ago: 2_880 },
];
/* The two seats the board already has: delegatus works now on five minutes; shop-web on fifteen. */
const ORDER_EVERY: Record<string, number | null> = { [KEYS.delegatus]: 5, [KEYS.shop]: 15, ...Object.fromEntries(ORDER_SEATS.map((seat) => [seat.project, seat.every])) };
if (ORDER_STATE) {
  for (const seat of ORDER_SEATS) {
    NAMES[seat.project] = seat.project;
    seats[seat.project] = conversation(seat.project, seat.project, {
      ...role("orchestrator"), projectName: seat.project, activity: "idle", proc: "running", mtime: now - seat.ago * MIN, lastAgentWorkAt: (now - seat.ago * MIN) * 1_000,
    });
  }
}
function legatusRead() {
  const local = Object.entries(seats).filter(([project]) => project !== LEGATUS_KEY).map(([project, path]) => ({
    project, conversationId: idOf(path), path, engine: "claude", model: "claude-opus-5-5", remote: false, machine: null, install: null,
    /* Only the owner's read carries a seat's tick. */
    ...(LEGATUS_STATE === "member" ? {} : { tick: { view: "summary", ...tickAnswer(project) } }) }));
  const remote = ORDER_STATE ? [remoteCard("repo-mobile", "work", "working", "codex", 75 * MIN)]
    : LEGATUS_STATE === "busy" || LEGATUS_STATE === "incident"
    ? [remoteCard(D, "work", "working"), remoteCard(S, "work", "waiting"), remoteCard(B, "work", "working", "claude"), remoteCard(D, "staging", "done"),
      remoteCard(S, "staging", "working"), remoteCard(B, "staging", "waiting", "claude"), remoteCard("repo-notes", "work", "working")]
    : LEGATUS_STATE === "normal" ? [remoteCard(B, "work", "working", "claude")] : [];
  const seat = legatusSeat ? { conversationId: idOf(legatusSeat), path: legatusSeat, engine: "codex", model: "gpt-6.2-sol", designatedAt: iso(86_400) } : null;
  /* A workspace member reads no seat and no machine count (`owner: false`). */
  /* The owner's read carries Legatus's own recovery alarm, as `/api/legatus` does. */
  const recoveryAlarm = legatusSeat && LEGATUS_STATE !== "member" ? recoveryAlarmFor(LEGATUS_KEY, idOf(legatusSeat), LEGATUS_ROTATED ? 2 : 1) : null;
  return { project: LEGATUS_KEY, seat, pending: false, owner: LEGATUS_STATE !== "member", workers: LEGATUS_STATE === "member" ? null : { running: LEGATUS_STATE === "empty" ? 0 : LEGATUS_STATE === "normal" ? 9 : 14, limit: 30 },
    ...(LEGATUS_STATE === "incident" ? { incident: {
      since: iso(34 * MIN),
      what: say("Пам’ять Viewer на робочому сервері росте на 1,2 ГБ за годину після релізу 1.42.0.", "Viewer memory on the work server grows 1.2 GB an hour since release 1.42.0."),
      doing: say("відклав два нові лейни на цьому сервері й чекає вашої відповіді про відкат.", "holds two new lanes on that server and waits for your answer about the rollback."),
      form: { reviewId: "pr_legatus_1", title: say("Відкотити реліз на 1.41.3?", "Roll the release back to 1.41.3?") },
    } } : {}),
    orchestrators: LEGATUS_STATE === "empty" ? [] : [...local, ...remote], ...(recoveryAlarm ? { recoveryAlarm } : {}) };
}
/* &timer= (slice 6): each waiting seat form's answer timer, on the notice the strip and the
   chip read and on the form the column draws. */
const TIMER = params.get("timer");
const TIMER_MINUTES = [50, 35, 22, 41];
const timerOf = (notice: PrototypeReviewNotice, at: number) => {
  const minutes = TIMER === "soon" ? [14, 9, 4, 2][at % 4]! : TIMER === "calm" ? [41, 52][at % 2]! : TIMER === "twelve" ? 12 : TIMER === "extended" ? 35 : TIMER_MINUTES[at % TIMER_MINUTES.length]!;
  if (TIMER === "running" || TIMER === "soon" || TIMER === "calm" || TIMER === "twelve" || TIMER === "extended") return { state: "running" as const, at: new Date(Date.now() + minutes * 60_000).toISOString() };
  if (TIMER === "cancelled") return { state: "cancelled" as const, at: new Date(Date.now() + minutes * 60_000).toISOString() };
  if (TIMER === "operator-only") return { state: "operator-only" as const };
  return undefined;
};
if (LEGATUS_STATE && TIMER && TIMER !== "none") {
  seatDecisions.filter((notice) => !notice.undelivered).forEach((notice, at) => { const timer = timerOf(notice, at); if (timer) notice.timer = timer; });
}
const timerView = (timer: PrototypeReviewNotice["timer"]) => {
  if (!timer) return {};
  if (timer.state === "operator-only") return { timer };
  const left = Math.max(0, Date.parse(timer.at) - Date.now());
  return { timer: { ...timer, ...(timer.state === "cancelled" ? { remainingMs: left } : {}), extendedMs: TIMER === "extended" ? 30 * 60_000 : 0,
    basis: say("Релізне вікно закривається сьогодні ввечері.", "The release window closes tonight."),
    takes: [{ questionId: "choice", label: say("Так", "Yes") }] } };
};
/* The forms `/api/projects/decisions` answers: the seats' own and the tasks' waiting rounds. */
function legatusDecisions(project: string | null) {
  const question = (title: string) => [{ id: "choice", text: title, options: [{ label: say("Так", "Yes"), recommended: true }, { label: say("Ні", "No") }] }];
  const fromSeats = seatDecisions.filter((notice) => !notice.undelivered).map((notice) => ({
    id: notice.reviewId, title: notice.title, project: notice.project, taskId: null, createdAt: notice.createdAt, source: notice.source ?? { conversationId: null }, variants: [], questions: question(notice.title), ...timerView(notice.timer) }));
  const fromTasks = tasks.flatMap((row) => {
    const review = row.prototypeReview as { waitingReviewId?: string | null; title?: string; createdAt?: string } | undefined;
    return review?.waitingReviewId ? [{ id: review.waitingReviewId, title: review.title ?? String(row.text), project: String(row.project), taskId: String(row.id), taskTitle: String(row.text),
      createdAt: review.createdAt ?? iso(3_600), source: { conversationId: null }, variants: [], questions: question(review.title ?? String(row.text)) }] : [];
  });
  return [...fromTasks, ...fromSeats].filter((row) => project === null || row.project === project).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
/* The seats' wake schedules, as the summary view answers them: Legatus every
   20 minutes, woken 7 minutes ago; every other seat on the hourly default. */
function tickAnswer(project: string) {
  const legatus = project === LEGATUS_KEY;
  const ordered = project in ORDER_EVERY;
  const every = ordered ? ORDER_EVERY[project]! : null;
  const minutes = legatus ? 20 : every ?? 60;
  const on = !ordered || every !== null;
  const settings = { project, enabled: on, wakeIntervalMinutes: legatus ? 20 : ordered && every !== 60 ? every : null, reason: null, monitorPrompt: null, until: null, updatedAt: legatus ? iso(3 * 3_600) : null, setBy: null };
  return {
    project, changed: false, at: iso(0), actor: { kind: "gateway", conversationId: null, project: null, seatEpoch: null },
    settings, effective: { enabled: on, wakeIntervalMinutes: minutes, reason: null, monitorPrompt: null, until: null, isDefault: !legatus && !ordered, configured: legatus || ordered, lapsed: false, updatedAt: settings.updatedAt },
    defaults: { project, enabled: true, wakeIntervalMinutes: null, reason: null, monitorPrompt: null, until: null, updatedAt: null, setBy: null },
    defaultWakeIntervalMinutes: 60, monitorPromptLength: 0, cardText: null,
    policy: { checkIntervalMinutes: 5, staleAfterMinutes: 15, retryGuardWakes: 2 },
    state: { lastCheckAt: iso(2 * MIN), lastWakeAt: iso(7 * MIN), lastWakeReasons: ["interval"], outstandingWake: params.get("wake") === "unconfirmed" ? { preparedAt: iso(0), dispatch: "returned" } : null, retryGuard: [], sourceGap: null, accountingGap: null },
    stateError: null, lastRun: { at: iso(2 * MIN), verdict: "quiet", reasons: [], delivery: null, detail: "nothing owed" },
    lastDelivery: { at: iso(7 * MIN), outcome: "landed" }, journalError: null,
  };
}
let agentAsk: AttentionRequestV1 | null = null;
/* What Legatus said in its chat: the operator's ask, then its answers, in the transcript's own lines. */
function legatusTranscript(): string {
  const line = (secondsAgo: number, body: Record<string, unknown>) => JSON.stringify({ timestamp: iso(secondsAgo), ...body });
  const said = (secondsAgo: number, text: string) => line(secondsAgo, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  const asked = (secondsAgo: number, text: string) => line(secondsAgo, { type: "user", message: { role: "user", content: text }, promptSource: "typed", origin: { kind: "human" } });
  const earlier = params.get("chat") === "long" ? Array.from({ length: 20 }, (_, index) => [
    asked((240 - index * 10) * MIN, say(`Як іде черга о ${8 + Math.floor(index / 2)}:${index % 2 ? "30" : "00"}?`, `How is the queue at ${8 + Math.floor(index / 2)}:${index % 2 ? "30" : "00"}?`)),
    said((239 - index * 10) * MIN, say(
      `Черга рухається: ${index + 3} лейни в роботі, ${index % 4} чекають на перевірку, жодна машина не вище цілі. Наступний пакет на злиття зберу, коли пройде перевірка.`,
      `The queue moves: ${index + 3} lanes running, ${index % 4} waiting for review, no machine above the target. I will build the next merge batch once review passes.`)),
  ]).flat() : [];
  return `${[
    ...earlier,
    asked(40 * MIN, say("Що зараз на машинах?", "What is on the machines now?")),
    said(39 * MIN, say("Дев’ять оркестраторів на трьох машинах; два чекають на ваші форми. Навантаження в межах цілі.",
      "Nine orchestrators on three machines; two wait on your forms. The load is inside the target.")),
    said(3 * MIN, LEGATUS_STATE === "incident"
      ? say("Пам’ять вище цілі: 88 %. Відкладаю два нові лейни, поки не звільниться, і питаю вас про відкат релізу.", "Memory is above the target at 88 %. I am holding two new lanes until it frees up, and asking you about the release rollback.")
      : say("Розподілив чергу між машинами; форми, яких я не вирішую сам, чекають у колонці.", "I spread the queue across the machines; the forms I do not decide alone wait in the column.")),
  ].join("\n")}\n`;
}
const legatusSystem = { ramTotal: 64e9, ramAvailable: LEGATUS_STATE === "incident" ? 7.7e9 : LEGATUS_STATE === "busy" ? 11e9 : 22e9, swapTotal: 8e9, swapUsed: 0,
  loadAverage: LEGATUS_STATE === "incident" ? 15 : LEGATUS_STATE === "busy" ? 13.6 : LEGATUS_STATE === "empty" ? 2.1 : 9.4, cpuCores: 16, capturedAt: new Date(now * 1000).toISOString() };

// A lane parked before any attempt: the same record the engine and MCP read.
if (params.get("scenario") === "hidden-lane") {
  setKanbanCardsOpenByDefault(true);
  files.splice(0); pipelines.splice(0); tasks.splice(0);
  task(D, "t-visibility", "assigned", LANG === "en" ? "Restore the hidden lane" : "Повернути приховану лінію");
  lane(D, "lane-visibility", LANG === "en" ? "Provisioning needs a decision" : "Підготовка потребує рішення", ["t-visibility"], "needs_decision",
    [{ id: "build" }], { runs: [], dismissedAt: iso(60), dismissedBy: { kind: "operator" }, stateDetail: "fixture provisioning refused" });
}

/* ── ?scenario=stops: «Needs you» holds forms only, beside stopped lanes (docs/design/needs-attention.md) ── */
const STOPS = params.get("scenario") === "stops";
/* `asks=none` keeps the five stops alone; `asks=one` adds the one form; otherwise the sixth stop, the form and two requests. */
const STOPS_ASKS = params.get("asks") !== "none" && params.get("asks") !== "one";
const STOPS_FORM = params.get("asks") !== "none";
const DISSERTATION = "dissertation";
const secretRequests: SecretRequestView[] = [];
const STOPS_KEY = "llv:fixture-stops-dismissed";
const stopsDismissed = new Set<string>(STOPS ? JSON.parse(localStorage.getItem(STOPS_KEY) ?? "[]") as string[] : []);
const keepStops = (id: string, undo: boolean) => {
  if (!STOPS) return;
  if (undo) stopsDismissed.delete(id); else stopsDismissed.add(id);
  localStorage.setItem(STOPS_KEY, JSON.stringify([...stopsDismissed]));
};
if (STOPS) {
  pipelines.splice(0); tasks.splice(0); seatDecisions.splice(0);
  for (let at = files.length - 1; at >= 0; at -= 1) if (files[at]!.path !== legatusSeat) files.splice(at, 1);
  for (const project of [D, S]) delete seats[project];
  NAMES[DISSERTATION] = "my-education-dissertation";
  const resets = new Date((now + 3 * 3_600) * 1_000).toISOString();
  const tail = (id: string) => ` · Viewer publication: owner; owner ${id}, epoch 1`;
  const stopped = (project: string, id: string, title: string, ago: number, detail: string, attempt: Record<string, unknown> | null, over: Record<string, unknown> = {}) => {
    const row = lane(project, id, title, [`t-${id}`], "needs_decision", attempt ? [{ id: "build", state: "needs_decision", ago }] : [{ id: "build" }], { stateDetail: detail + tail(id), ...over });
    if (attempt) Object.assign(row.runs[0]!.attempts[0]!, { verdict: null, error: detail }, attempt);
    else Object.assign(row, { runs: [], createdAt: iso(ago) });
    task(project, `t-${id}`, "assigned", title);
    if (stopsDismissed.has(id)) row.dismissedAt = iso(0);
  };
  stopped(B, "a41c07d2", say("Нагадування в боті про оплату", "Payment reminders in the bot"), 40 * MIN,
    `no allowed codex account has capacity for project ${B} (allowed codex accounts: main, spare); resetsAt=${resets}`, { effectiveRole: { ...kanbanRole("builder"), engine: "codex" }, agentPath: null });
  stopped(S, "b7730e19", say("Пошук по каталогу з фільтрами", "Catalogue search with filters"), 2 * 3_600,
    "fail-edge budget exhausted after 3 round(s) (onExhausted: park): P1 — src/catalogue/filters.ts:88 drops the price range on the second page", { state: "failed" });
  stopped(DISSERTATION, "c95d1f40", say("Аркуш рівня 0 та збереження даних", "Level 0 sheet and data storage"), 3 * 86_400, "stage verdict: needs_decision", {
    verdict: { status: "needs_decision" }, report: { seq: 1, at: iso(3 * 86_400), verdict: { status: "needs_decision" }, calls: 1,
      summary: say("Тримати записи інтерв’ю десять років чи до захисту?", "Keep the interview recordings for ten years or until the defence?") } });
  stopped(D, "d2086ab5", say("Звіт про витрати за тиждень", "Weekly spend report"), 25 * MIN,
    "structured host exited before its session was discovered (exit 1): spawn ENOENT", { agentPath: null, conversationId: null });
  stopped(D, "e6f14c83", say("Переклад сторінки налаштувань", "Translate the settings page"), 6 * 3_600,
    "private-install-writer-live (possible-writer); inspect the last provisioning step and retry-stage", null);
  if (STOPS_ASKS) stopped(S, "f3b9d027", say("Картка товару на телефоні", "Product card on the phone"), 50 * MIN,
    "recorded check verification needs reconciliation; durable receipts retain the original result", {});
  const secret = (n: string, project: string, key: string, path: string, ago: number, purpose: string): SecretRequestView => ({
    id: `sr_${n.repeat(32)}`, project, createdAt: (now - ago) * 1_000, expiresAt: (now + 20 * 3_600) * 1_000, state: "pending", purpose, format: "token",
    requester: { title: say("Оплата частинами", "Pay in instalments"), role: "agent", engine: "claude" },
    destination: { kind: "env", key, path, effect: "env-add", git: "ignored" }, destinationRevision: n.repeat(64),
  });
  if (STOPS_ASKS) secretRequests.push(
    secret("1", S, "PAYMENTS_WEBHOOK_SECRET", "/repo/shop-web/.env.local", 15 * MIN, say("Ключ платіжного сервісу, щоб перевірити повернення коштів на тестовому магазині", "The payment service key, to check refunds on the test shop")),
    secret("2", B, "BOT_TOKEN", "/repo/tg-bot/.env", 55 * MIN, say("Токен тестового бота", "The test bot token")),
  );
  if (STOPS_FORM) seatDecisions.push({ id: "prototype:pr_stops_form", project: S, taskId: null, reviewId: "pr_stops_form", createdAt: iso(12 * MIN), asks: "questions",
    title: say("Яким провайдером розстрочки користуватися?", "Which instalment provider should we use?"), source: { conversationId: null }, target: { kind: "seat-decision", project: S, reviewId: "pr_stops_form" } });
}

/* The dismissal route, recorded the way the server records it: a
   conversation's reason on its entry, a lane's instant on the lane, a
   question's resolution in the report log, which takes it off its seat. */
const allAsks = new Map<number, { file: FileEntry; ask: NonNullable<FileEntry["bridgeAsk"]> }>();
for (const entry of files) for (const ask of entry.bridgeAsks ?? []) allAsks.set(ask.seq!, { file: entry, ask });
function dismiss(subjects: DismissalSubjectRequest[], undo: boolean): unknown[] {
  const at = new Date().toISOString();
  const by = { kind: "operator", surface: innerWidth < 768 ? "phone" : "desktop" } as const;
  const done: unknown[] = [];
  for (const subject of subjects) {
    if (subject.kind === "report") {
      const held = allAsks.get(subject.seq);
      if (!held) continue;
      const asks = held.file.bridgeAsks ?? [];
      if (undo) {
        resolvedQuestions.delete(subject.seq);
        if (!asks.some((entry) => entry.seq === subject.seq)) held.file.bridgeAsks = [...asks, held.ask].sort((a, b) => a.seq! - b.seq!);
      } else {
        resolvedQuestions.set(subject.seq, at);
        held.file.bridgeAsks = asks.filter((entry) => entry.seq !== subject.seq);
      }
      held.file.bridgeAsk = held.file.bridgeAsks!.at(-1) ?? null;
      done.push({ kind: "report", seq: subject.seq });
    } else if (subject.kind === "pipeline") {
      const target = pipelines.find((entry) => entry.id === subject.pipelineId);
      if (!target) continue;
      Object.assign(target, undo ? { dismissedAt: null, dismissedBy: null } : { dismissedAt: at, dismissedBy: by });
      keepStops(target.id, undo);
      done.push({ kind: "pipeline", pipelineId: subject.pipelineId });
    } else {
      const target = files.find((entry) => entry.path === subject.path);
      if (!target) continue;
      if (undo) delete target.attentionDismissal;
      else target.attentionDismissal = { at, by, reasonId: subject.reasonId ?? null };
      done.push({ kind: "conversation", conversationId: target.conversationId });
    }
  }
  return done;
}

/* «Готово»: finished work the operator accepts, answered and recorded the
   way `/api/attention/done` does. Invented sentences, numbers and pictures. */
const DONE = params.has("done");
const doneFrame = (bleed: boolean) => {
  const card = (y: number, title: string, line: string) => `<g opacity="${bleed ? 0.72 : 1}"><rect x="40" y="${y}" width="640" height="150" rx="18" fill="#1b1f29" stroke="#2c3240"/>`
    + `<text x="72" y="${y + 56}" font-family="sans-serif" font-size="30" font-weight="700" fill="#e8eaf0">${title}</text>`
    + `<text x="72" y="${y + 104}" font-family="sans-serif" font-size="22" fill="#9aa3b5">${line}</text></g>`;
  const body = card(28, "Ключі ідемпотентності", "для повернень коштів") + card(156, "Backoff для повторів вебхуків", "Експоненційна затримка з jitter") + card(284, "Ліміт на /refunds", "20 на хвилину для продавця, далі 429");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="720" height="460" viewBox="0 0 720 460"><rect width="720" height="460" fill="#0f1218"/>${body}</svg>`)}`;
};
const doneAt = (secondsAgo: number) => iso(secondsAgo);
const donePr = (number: number) => ({ repository: "example/delegatus", number, url: `https://github.com/example/delegatus/pull/${number}` });
const done = (key: string, over: Partial<DoneItemV1>): DoneItemV1 => ({
  key, kind: "pr", look: "technical", project: D, at: doneAt(6 * 3_600), createdAt: doneAt(6 * 3_600), title: "", icon: null, refs: {},
  frame: null, frameCheckedAt: doneAt(6 * 3_600), acknowledgedAt: null, acknowledgedBy: null, ...over,
});
const TECHNICAL: Array<[number, string, string]> = [
  [2698, "Видалення акаунта спершу звіряє файл на диску; старі домівки йдуть в архів.", "user-x"],
  [2699, "Повідомлення агенту доходять і під час прибирання; прогрес відправки чесний.", "send"],
  [2708, "Друга відмова хука зберігається після падіння процесу.", "shield"],
  [2709, "Агент не стартує, коли вільної пам’яті менше за нижню межу.", "memory-stick"],
  [2710, "Тести бекенду працюють в ізольованому стані й не чіпають живий.", "flask-conical"],
  [2717, "Налаштування акаунтів читаються для того проєкту, якому належать.", "settings"],
  [2694, "Повідомлення до Claude під час його ходу стають у чергу.", "messages-square"],
  [2704, "HTTP MCP зберігає ідентичність після міграції; скасування клієнта не зачіпає інших.", "plug"],
  [2705, "Мерджер приймає тестові контракти, які погодило рев’ю.", "git-merge"],
  [2723, "Автомердж чекає лише обов’язкових перевірок main.", "circle-check"],
];
const doneItems: DoneItemV1[] = DONE ? [
  done("pr:example/delegatus#2691", { look: "visible", at: doneAt(8 * 3_600), title: "Лендінг: картки в демо більше не просвічують одна крізь одну", icon: "layers", refs: { pr: donePr(2691), pipelineId: "lane-landing" },
    frame: { src: doneFrame(false), before: doneFrame(true), caption: "Демо на лендінгу" } }),
  done("deploy:fixture-deploy", { kind: "deploy", look: "deploy", project: null, at: doneAt(5 * 3_600), refs: { deploymentId: "fixture-deploy", sha: "1c41d361".padEnd(40, "0"), phase: "succeeded" } }),
  done("report:fixture-publication", { kind: "report", look: "publication", at: doneAt(5.5 * 3_600), title: "Лендінг опубліковано з новим демо", refs: { reportId: "fixture-publication" } }),
  ...TECHNICAL.map(([number, title, icon], index) => done(`pr:example/delegatus#${number}`, { at: doneAt(7 * 3_600 - index * 600), title, icon, refs: { pr: donePr(number) } })),
  done("pipeline:lane-voice-models:done", { kind: "pipeline", look: "closed", at: doneAt(4 * 3_600), title: "Аналіз моделей для голосового режиму", icon: "audio-lines", refs: { pipelineId: "lane-voice-models" } }),
  done("pipeline:lane-merge-order:done", { kind: "pipeline", look: "closed", at: doneAt(4.5 * 3_600), title: "Порядок об’єднання механізмів злиття", icon: "git-pull-request", refs: { pipelineId: "lane-merge-order" } }),
  done("task:t-shop-tray", { kind: "task", look: "closed", project: S, at: doneAt(3 * 3_600), title: "Прибрано порожній лоток прихованих", icon: "archive", refs: { taskIds: ["t-shop-tray"] } }),
  done("report:fixture-incident", { kind: "report", look: "incident", at: doneAt(9 * 3_600), title: "Сім ліній зависли після перемикання швидкості; етапи перезапущено.", refs: { reportId: "fixture-incident" } }),
  done("limit:codex:acct-b:session:1", { kind: "limit", look: "limit", project: null, at: doneAt(6.2 * 3_600),
    refs: { account: { engine: "codex", accountId: "acct-b", window: "session", label: "B" }, limit: { from: doneAt(6.2 * 3_600), to: doneAt(4 * 3_600), lanes: 16 } } }),
] : [];
if (params.has("doneframes") && doneItems[0]) {
  const item = doneItems[0];
  const state = params.get("doneframes");
  const src = state === "error" ? "/api/image?done=evicted&media=missing" : params.get("done-frame-src")!;
  doneItems.splice(0,doneItems.length,{...item,frame:{src,caption:"Saved result",...(state === "missing" ? {unavailable:true} : {}),...(state === "retained" ? {before:src} : {})}});
}
/* The forms scenario's «Готово»: 631 finished items nobody accepted, the
   count the operator saw on 2026-11-26. None of them counts in «Needs you». */
if (FORMS !== null && !DONE) {
  const kinds = [
    { kind: "task", look: "closed", uk: "Задачу закрито", en: "Task closed" },
    { kind: "pr", look: "technical", uk: "Технічне виправлення злито", en: "Technical fix merged" },
    { kind: "pipeline", look: "closed", uk: "Лейн завершено", en: "Lane finished" },
  ] as const;
  for (let index = 0; index < 631; index += 1) {
    const kind = kinds[index % kinds.length]!;
    doneItems.push(done(`${kind.kind}:fixture-finished-${index + 1}`, { kind: kind.kind, look: kind.look, project: [D, S, B][index % 3]!, at: doneAt(600 + index * 800),
      title: say(`${kind.uk} №${index + 1}`, `${kind.en} #${index + 1}`) }));
  }
}
(window as unknown as { __doneFixture?: { count: number } }).__doneFixture = { count: doneItems.length };

let board = {
  schemaVersion: 1, revision: 1, updatedAt: new Date(0).toISOString(), pathAliases: {},
  prefs: { manual: [], hidden: [], expanded: [], favorites: [], foldedEngineChildIds: [], expandedEngineTrayParentIds: [], viewMode: "scheme", desktopBoard: "kanban", taskPanelOpen: false },
} as unknown as BoardProjectStateV1;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const serverFetch = window.fetch.bind(window);
const ALARM = params.get("alarm");
const ALARM_SEAT = params.get("alarmSeat");
const ALARM_COUNT = params.has("alarmCount") ? Number(params.get("alarmCount")) : null;
const fixtureWrites: Array<{ method: string; path: string }> = [];
(window as unknown as { __fixtureWrites: typeof fixtureWrites }).__fixtureWrites = fixtureWrites;
/* The standing recovery alarm the seat read carries, as the server builds it. */
function recoveryAlarmFor(project: string, conversationId: string, seatEpoch: number) {
  if (!ALARM) return null;
  const legatus = project === LEGATUS_KEY;
  if (ALARM_SEAT && ALARM_SEAT !== (legatus ? "legatus" : "project")) return null;
  if (!legatus && project !== D) return null;
  return {
    kind: ALARM === "recovered" ? "unconfirmed-messages" : ALARM === "failed" ? "replacement-failed" : "unfinished-session",
    role: legatus ? "legatus" : "orchestrator", projectName: legatus ? "" : NAMES[project] ?? project, conversationId, seatEpoch,
    since: iso(37 * MIN), lastUnresponsiveAt: ALARM === "recovered" ? iso(12 * MIN) : null, recovered: ALARM === "recovered",
    unconfirmed: ALARM === "recovered" ? ALARM_COUNT ?? 3 : null, waiting: ALARM === "recovered" ? null : ALARM_COUNT ?? 2,
    nextAttemptAt: ALARM === "failed" ? new Date((now + 4 * MIN) * 1_000).toISOString() : null,
  };
}
/* ── ?autonomy=on|off|unread (the «How far Legatus decides alone» block) ──
   Synthetic forms only: the log's rows are generated from a fixed list, newest
   first, one every 37 minutes, with a cursor in the log's own `at/reviewId`
   shape, so a count walks the same pages it walks against the server. */
const AUTONOMY = params.get("autonomy");
const ISSUE_POLICY = params.get("issuePolicy") ?? "off";
const ANSWERS_PARAM = params.get("answers") ?? "7";
const ANSWER_COUNT = /^\d+$/.test(ANSWERS_PARAM) ? Number(ANSWERS_PARAM) : 0;
const ANSWER_FORMS = [
  { project: KEYS.shop, uk: "Який кеш обрати для каталогу?", en: "Which cache should the catalog use?", options: [["Redis", "Redis"], ["У пам’яті", "In memory"]] },
  { project: D, uk: "Злити лейни підряд чи по одному?", en: "Merge the lanes in a row or one at a time?", options: [["По одному", "One at a time"], ["Підряд", "In a row"]] },
  { project: KEYS.bot, uk: "Повторити невдалу розсилку зараз чи вранці?", en: "Retry the failed broadcast now or in the morning?", options: [["Зараз", "Now"], ["Вранці", "In the morning"]] },
  /* A question that wraps over several lines wherever it is drawn. */
  { project: KEYS.shop, uk: "Перенести нічне перевбудовування пошукового індексу каталогу на ранок, коли навантаження нижче, чи лишити його вночі разом із резервними копіями й розсилкою дайджесту?",
    en: "Move the nightly rebuild of the catalog's search index to the morning, when the load is lower, or keep it at night together with the backups and the digest broadcast?",
    options: [["На ранок", "To the morning"], ["Лишити вночі", "Keep it at night"]] },
] as const;
const answerRow = (index: number) => {
  const form = ANSWER_FORMS[index % ANSWER_FORMS.length]!;
  const reviewId = `pr_${(index + 1).toString(16).padStart(32, "0")}`;
  const pick = (index % 2) as 0 | 1;
  const [ukLabel, enLabel] = form.options[pick];
  const chosen = [{ questionId: "q1", question: say(form.uk, form.en), labels: [say(ukLabel, enLabel)] }];
  /* Every fourth form held a second question. */
  if (index % 4 === 3) chosen.push({ questionId: "q2", question: say("Чи потрібне ревʼю?", "Is a review needed?"), labels: [say("Так", "Yes")] });
  return { id: reviewId, reviewId, at: iso((index + 1) * 37 * MIN), project: form.project, taskId: null, subject: say(form.uk, form.en),
    decidedBy: { kind: "legatus", conversationId: legatusSeat ? idOf(legatusSeat) : "conversation_legatus-fixture" }, chosen };
};
function answersPage(limit: number, before: string | null) {
  const start = before ? Number.parseInt(before.split("/pr_")[1] ?? "", 16) : 0;
  const end = Math.min(ANSWER_COUNT, start + limit);
  const rows = Array.from({ length: Math.max(0, end - start) }, (_, offset) => answerRow(start + offset));
  const last = rows[rows.length - 1];
  return { decisions: rows, nextBefore: end < ANSWER_COUNT && last ? `${last.at}/${last.reviewId}` : null };
}
function settingsRead() {
  return {
    ok: true, locale: { value: LANG, source: "chosen", changedAt: iso(86_400) }, timeZone: { value: Intl.DateTimeFormat().resolvedOptions().timeZone, changedAt: iso(86_400) },
    commitAttribution: null, diskCleaner: null,
    legatus: AUTONOMY === "on" ? { enabled: true, changedAt: iso(3_600), changedBy: { kind: "operator" } } : null,
  };
}
window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), location.origin);
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET") fixtureWrites.push({ method, path: url.pathname });
  if (url.pathname === "/api/task-icons") return serverFetch(url.pathname + url.search);
  if (url.pathname === "/api/files") {
    return json({
      files, projectCatalog: Object.values(KEYS).map((project) => ({ project, conversations: files.filter((entry) => entry.project === project).length, smt: now - 20 })),
      projectDisplayNames: NAMES, flows: [], pipelines, workflows: [], tasks, workLinks: { pipelines: {}, tasks: {} }, systemHealth: {},
      ...(seatDecisions.length ? { seatDecisions } : {}),
      ...(STOPS ? { secretRequestNotices: secretRequests.map(({ id, project, createdAt, expiresAt, destination }) => ({ id, project, createdAt, expiresAt, target: secretTarget(destination.path, destination.key) })) } : {}),
    });
  }
  if (url.pathname === "/api/tasks" && method === "GET") return json({ tasks });
  if (url.pathname === "/api/board") {
    if (method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as { mutations?: BoardMutationV1[] };
      const reduced = applyBoardMutations(board, body.mutations ?? []);
      board = { ...reduced, schemaVersion: 1, revision: board.revision + 1, pathAliases: reduced.pathAliases ?? {} } as BoardProjectStateV1;
      return json({ ok: true, applied: true, board });
    }
    return json({ ok: true, board });
  }
  if (LEGATUS_ROTATED && url.pathname === "/api/orchestrator/reports" && url.searchParams.get("project") === LEGATUS_KEY) return json(legatusReportPage());
  if (url.pathname === "/api/orchestrator/reports") return json(url.searchParams.get("project") === D ? reportPage() : { ...reportPage(), project: url.searchParams.get("project"), entries: [], questions: { open: [], resolved: [] } });
  if (url.pathname === "/api/attention/dismissals" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as { target: { kind: "subjects"; subjects: DismissalSubjectRequest[] } | DismissalSubjectRequest; undo?: boolean };
    const subjects = body.target.kind === "subjects" ? body.target.subjects : [body.target];
    const dismissed = dismiss(subjects, body.undo === true);
    return json({ ok: true, dismissed, alreadyClear: [], changed: [], at: new Date().toISOString(), by: { kind: "operator" }, undo: body.undo === true });
  }
  if ((DONE || FORMS !== null) && url.pathname === "/api/attention/done") {
    if (method === "GET") return json({ ok: true, items: doneItems.filter((item) => !item.acknowledgedAt), revision: 1 });
    const body = JSON.parse(String(init?.body)) as { keys: string[]; undo?: boolean; surface?: "desktop" | "phone" };
    const changed = doneItems.filter((item) => body.keys.includes(item.key) && Boolean(item.acknowledgedAt) === (body.undo === true));
    for (const item of changed) {
      item.acknowledgedAt = body.undo ? null : new Date().toISOString();
      item.acknowledgedBy = body.undo ? null : { kind: "operator", surface: body.surface === "phone" ? "phone" : "desktop" };
    }
    return json({ ok: true, changed });
  }
  if (url.pathname === "/api/projects/settings") {
    return json({ ok: true, project: url.searchParams.get("project") ?? D, mergeOnReview: { enabled: true, changedAt: iso(86_400), changedBy: "operator" }, bridgeReports: { enabled: true, changedAt: iso(86_400), changedBy: "operator" }, github: "example/delegatus" });
  }
  if (url.pathname === "/api/orchestrator/seat") {
    if (url.searchParams.get("scope") === "all") {
      const all = Object.values(seats);
      return json({ all: { conversationIds: all.map(idOf), paths: all, previous: { conversationIds: AUTO_RETIRED_PATHS.map(idOf), paths: AUTO_RETIRED_PATHS } } });
    }
    const project = url.searchParams.get("project") ?? D;
    const path = seats[project];
    if (!path) return json({ seat: null, pending: null, exists: true });
    const rotated = LEGATUS_ROTATED && project === LEGATUS_KEY;
    return json({
      seat: { project, seatEpoch: rotated ? 2 : 1, conversationId: idOf(path), path, mandate: "Вести дошку.", state: "active", designatedAt: iso(86_400), activatedAt: iso(86_000), predecessorConversationId: rotated ? LEGATUS_BEFORE : null, intent: { clientRequestId: `seat-${project}`, mode: "existing", launchId: null, error: null } },
      pending: null, exists: true,
      recoveryAlarm: recoveryAlarmFor(project, idOf(path), rotated ? 2 : 1),
      ...(rotated ? { currentTask: null, previous: [{ conversationId: LEGATUS_BEFORE, path: null, title: null, engine: "codex", heldFrom: iso(3 * 86_400), heldTo: iso(86_000), taskId: null, hasNotes: false }] } : {}),
    });
  }
  /* Legatus's own seat as the status read answers it: what its settings name. */
  if (legatusSeat && url.pathname === "/api/orchestrator/seat/status" && url.searchParams.get("project") === LEGATUS_KEY) {
    return json({ project: LEGATUS_KEY, designated: true, conversationId: idOf(legatusSeat), predecessorConversationId: null, engine: "codex", model: "gpt-6.2-sol", effort: "low", accountId: "main", cwd: null,
      context: { tokens: 310_000, limit: 1_000_000, percent: 31, estimated: false, basis: "" }, rotation: { recommended: false, level: "none", reasons: [], causes: [], thresholdUnknown: false } });
  }
  if (LEGATUS_STATE && AUTONOMY && method === "GET") {
    if (url.pathname === "/api/operator/settings") return AUTONOMY === "unread" ? json({ error: "unavailable" }, 500) : json(settingsRead());
    if (url.pathname === "/api/operator/settings/issue-report-policy") {
      return ISSUE_POLICY === "unread" ? json({ error: "unavailable" }, 500)
        : json({ policy: ISSUE_POLICY === "on" ? { operatorProof: true, enabled: true, changedAt: iso(7_200), changedBy: { kind: "operator" }, revision: "fixture-policy" } : null });
    }
    if (url.pathname === "/api/legatus/decisions") {
      if (ANSWERS_PARAM === "denied") return json({ error: "operator_only" }, 403);
      if (ANSWERS_PARAM === "unread") return json({ error: "unavailable" }, 500);
      return json(answersPage(Number(url.searchParams.get("limit") ?? 50), url.searchParams.get("before")));
    }
  }
  if (LEGATUS_STATE && url.pathname === "/api/legatus" && method === "GET") return json(legatusRead());
  /* An answer, as the server takes it: the form leaves the waiting list, and the answer is the project's next read. */
  if (STOPS && url.pathname === "/api/projects/decisions" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as { project: string; reviewId: string };
    const at = seatDecisions.findIndex((notice) => notice.reviewId === body.reviewId);
    if (at >= 0) seatDecisions.splice(at, 1);
    return json({ project: body.project, decisions: legatusDecisions(body.project), secretRequests });
  }
  if (LEGATUS_STATE && url.pathname === "/api/legatus/changes" && method === "GET") return json({ changes: CHANGES ? legatusChangeRows() : [], next: null });
  if (LEGATUS_STATE && CHANGES && url.pathname === `/api/legatus/changes/${changeId(5)}/undo` && method === "POST") {
    changeUndone = true;
    return json({ change: legatusChangeRows()[0] });
  }
  if (LEGATUS_STATE && CHANGES && url.pathname === `/api/legatus/changes/${changeId(4)}/undo` && method === "POST") return json({ error: "changed", code: "changed_since" }, 409);
  if (LEGATUS_STATE && url.pathname === "/api/legatus/decisions" && method === "GET") {
    const page = answeredPage(url.searchParams.get("before"));
    return json(page.body, page.status);
  }
  if (LEGATUS_STATE && /^\/api\/legatus\/decisions\/pr_[0-9a-f]{32}\/mine$/.test(url.pathname) && method === "POST") {
    return json({ id: url.pathname.split("/")[4], decidedBy: { kind: "legatus", conversationId: "conversation_legatus" }, mine: { at: new Date(now * 1_000).toISOString(), by: { kind: "operator" } } });
  }
  /* «Change» in «Answered for you»: the newest decision's form opens under its row; any other has left (a draft in Legatus's chat). */
  if (LEGATUS_STATE && ANSWERED !== null && url.pathname === "/api/projects/decisions" && method === "GET" && url.searchParams.get("review")) {
    const project = url.searchParams.get("project");
    const subject = say("Коли вмикати новий шлюз?", "When should the new gateway go live?");
    return json({ project, decisions: [], round: url.searchParams.get("review") !== answeredId(6) ? null : {
      id: answeredId(6), taskId: "task-answered-6", project, title: subject, variants: [], createdAt: iso(70 * MIN), source: { conversationId: "conversation_legatus" },
      questions: [{ id: "q", text: subject, other: true, options: answeredOptions() }],
      decision: { chosen: [], comment: "", at: iso(12 * MIN), answers: [{ questionId: "q", options: [0] }], delivery: { state: "sent", retryable: false } },
    } });
  }
  /* «Save change» there is accepted as the server accepts the operator's revision. */
  if (LEGATUS_STATE && ANSWERED !== null && url.pathname === "/api/projects/decisions" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as { reviewId: string; answers: Array<{ questionId: string; options: number[] }> };
    answeredChange = { reviewId: body.reviewId, current: { author: "operator", at: new Date(now * 1_000).toISOString(),
      chosen: body.answers.map((answer) => ({ questionId: answer.questionId, labels: answer.options.flatMap((index) => answeredOptions()[index]?.label ?? []) })) } };
    return json({ project: LEGATUS_KEY, decisions: [] });
  }
  if (LEGATUS_STATE && url.pathname === "/api/projects/decisions" && method === "GET") {
    const all = url.searchParams.get("scope") === "all";
    return json({ project: all ? "*" : url.searchParams.get("project"), decisions: legatusDecisions(all ? null : url.searchParams.get("project")), ...(STOPS ? { secretRequests } : {}) });
  }
  if (LEGATUS_STATE && url.pathname === "/api/resources") return json({ system: legatusSystem, sessions: [] });
  if (url.pathname === "/api/conversations") return json({ items: [], total: 0, nextCursor: null });
  if (url.pathname === "/api/runtime/snapshot") return json({ code: RUNTIME_PLANE_ABSENT }, 503);
  if (params.get("voice") === "1" && url.pathname === "/api/voice-companion/settings") return json({
    enabled: true, callMemory: false, backend: "codex", monthlyCapUsd: 20, keySource: "missing", keyEnvironment: "OPENAI_API_KEY",
    month: "2026-10", usageUsd: 0, reservedUsd: 0, incomplete: false, uncertainSession: false,
  });
  if (params.get("agentAsk") === "1" && url.pathname.startsWith("/api/attention")) {
    const device = url.searchParams.get("deviceId");
    const at = new Date();
    if (!agentAsk && (window as unknown as { __fixtureRaise?: boolean }).__fixtureRaise) agentAsk = {
      id: "attention_fixture", createdAt: at.toISOString(), requestedBy: { rootId: "root-fixture" }, origin: "root-agent",
      target: { kind: "conversation", path: prose }, frameAtCreation: { project: D, rect: { x: 0, y: 0, w: 0, h: 0 }, boardRevision: null },
      intent: "open", zoom: "inspect", reason: say("Експорт звітів готовий до перегляду", "The report export is ready to look at"), state: "accepted", stateChangedAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + 600_000).toISOString(), offeredTo: device ? [device] : [], ...(device ? { acknowledgedBy: device, acceptedVia: "auto-follow" } : {}), returnPoints: [], revision: 1,
    };
    if (url.pathname === "/api/attention/attention_fixture" && method === "POST" && agentAsk) {
      const event = JSON.parse(String(init?.body)) as AttentionEvent;
      const outcome = applyAttentionEvent(agentAsk, event, { now: at });
      (window as unknown as { __fixtureAsk: unknown[] }).__fixtureAsk = [...((window as unknown as { __fixtureAsk?: unknown[] }).__fixtureAsk ?? []), event.kind];
      if (!outcome.ok) return json({ error: outcome.reason, state: agentAsk.state }, 409);
      agentAsk = outcome.request;
      return json({ ok: true, request: agentAsk });
    }
    if (url.pathname === "/api/attention" && device && agentAsk) {
      const entry = { request: agentAsk, status: offerStatusForDevice(agentAsk, device), returnAvailable: returnControlIsLive(agentAsk, device, at) };
      return json({ ok: true, rootId: "root-fixture", offer: entry.status === "actionable" || entry.status === "following" ? entry : null, live: [entry], expired: [], records: null, notices: [] });
    }
    /* The phone names no device and reads the request as one of its notices. */
    if (url.pathname === "/api/attention" && agentAsk) return json({ ok: true, rootId: "root-fixture", offer: null, live: [], expired: [], records: null,
      notices: [{ id: agentAsk.id, reason: agentAsk.reason, target: agentAsk.target, contextLabel: null, raisedBy: null, createdAt: agentAsk.createdAt }] });
  }
  if (url.pathname === "/api/attention") return json({ ok: true, rootId: "root-fixture", offer: null, live: [], expired: [], records: null, notices: [] });
  if (url.pathname === "/api/logs" && method === "POST") {
    const asked = JSON.parse(String(init?.body ?? "{}")) as { reqs?: Array<{ id: string; path?: string; offset?: number }> };
    return json({ chunks: Object.fromEntries((asked.reqs ?? []).map((req, index) => {
      if (legatusSeat && req.path === legatusSeat) {
        const data = legatusTranscript();
        const size = new TextEncoder().encode(data).length;
        return [req.id ?? String(index), { offset: size, start: 0, size, data: (req.offset ?? 0) >= size ? "" : data }];
      }
      return [String(index), { offset: 0, start: 0, size: 0, data: "" }];
    })) });
  }
  if (LEGATUS_STATE && url.pathname === "/api/monitor/seat-tick/settings" && method === "GET") {
    /* The settings route is the owner's: a member's card asks and is refused. */
    if (LEGATUS_STATE === "member") return json({ error: "workspace access denied (route-target)", code: "workspace_forbidden", check: "route-target" }, 403);
    return json(tickAnswer(url.searchParams.get("project") ?? D));
  }
  if (url.pathname === "/api/accounts") return json({ claude: { active: "main", accounts: [{ id: "main", label: "main", kind: "managed", authPresent: true, authHealth: "authenticated", loginPending: false, loginState: "authenticated", deviceAuth: null }], migration: null, autoBalance: null }, codex: { active: "", accounts: [], migration: null, autoBalance: null } });
  if (url.pathname === "/api/telegram") return json({ telegram: { phase: "disconnected", login: null, identity: null, credentialRef: null, lastHealthCheckAt: null, error: null, credentialsConfigured: true } });
  if (url.pathname === "/api/telegram/bot") return json({ bot: { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] } });
  if (params.has("debug")) console.log("unanswered", method, url.pathname + url.search);
  return json({}, 404);
}) as typeof fetch;

try {
  localStorage.setItem("llv_lang", LANG);
  localStorage.setItem("llvProject", OVERVIEW ? "__overview__" : D);
  /* The seat folded on top (§4: "seat collapsed"), or open at the side for B's width frame.
     A height dragged on this page is kept through a reload, as the Viewer keeps it. */
  const dragged = (JSON.parse(localStorage.getItem("llv:kanban-seat:v2") ?? "null") as { height?: unknown } | null)?.height;
  localStorage.setItem("llv:kanban-seat:v2", JSON.stringify({ height: typeof dragged === "number" ? dragged : null, collapsed: { [D]: !SEAT_BESIDE }, placement: SEAT_BESIDE ? "side" : "top", width: null, topWidths: {}, sideWidths: {}, heightV: 2 }));
} catch { /* private mode */ }
if (!OVERVIEW && !location.hash) location.hash = `#p=${D}`;

/* A message another conversation received, as its feed draws it. */
const received = (peer: string, text: string) => ({ kind: "tmsg" as const, ts: iso(3 * MIN), peer, summary: "", text, internal: true });
function LegatusSurface({ surface }: { surface: string }) {
  if (surface === "feed") return (
    <main className="mx-auto flex max-w-3xl flex-col p-3" data-legatus-surface="feed">
      <div data-from="legatus"><TimelineItem item={received("legatus", say("Перенеси нічний деплой на ранок: пам’ять вище цілі.", "Move the night deploy to the morning: memory is above the target."))} /></div>
      <div data-from="orchestrator"><TimelineItem item={received("orchestrator", say("Лейн ліміту задач чекає на ваше ревʼю.", "The task limit lane waits on your review."))} /></div>
    </main>
  );
  const project = surface === "dock-project" ? D : LEGATUS_KEY;
  return (
    <div className="flex h-dvh min-h-0 justify-start" data-legatus-surface={surface}>
      <OrchestratorDock project={project} projectName={project === D ? "delegatus" : say("Легат", "Legatus")} files={files} onClose={() => undefined} />
    </div>
  );
}
const SURFACE = params.get("legatusSurface");
createRoot(document.getElementById("root")!).render(SURFACE ? <LegatusSurface surface={SURFACE} /> : <Viewer />);
document.body.setAttribute("data-needs-you-fixture-ready", "");
