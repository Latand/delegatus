import { expect, test } from "bun:test";

import { laneRouteKey } from "@/lib/attention/routeTypes";
import { translate, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import { cpuQueueDetail } from "@/lib/runtime/cpuQueueText";
import { lanesWait } from "@/lib/pipelines/laneStanding";
import { taskMotion } from "@/lib/tasks/motion";
import type { BoardTask } from "@/lib/tasks/types";

import { cardDoing, cardFace, cardLanes, goingOn, remoteFace, type FaceWords } from "./cardFace";
import { cardNews, newsText } from "./CardFacts";
import { cardMenuGroups, columnMenuGroups, type CardMenuPorts, type MenuRow } from "./cardMenu";
import { cardState } from "./cardState";
import { columnShares } from "./ColumnHeader";
import { menuBeside, menuUnder } from "./GroupMenu";
import type { KanbanCard } from "./kanbanModel";
import { laneChain, taskStageProgress } from "./laneChain";
import { summarizePipeline } from "./pipelineSummary";
import { chainRoom } from "./StageChain";
import { popoverPlace } from "./statePopover";
import type { ChronologyEntry } from "./taskChronologyModel";
import { edgeAbove } from "./wholeLines";

/*
 * The board card as data (docs/design/board-rewrite/README.md): where a lane
 * stands, the words and the tone of the card's one dot, what its menus hold,
 * and the geometry that keeps text whole.
 */

const NOW = Date.parse("2026-12-21T12:00:00Z");
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const say = (locale: "en" | "uk"): TFunction => ((key: string, params?: Record<string, unknown>) => translate(locale, key as never, params as never)) as TFunction;
const en = say("en");
const words = (locale: "en" | "uk" = "en"): FaceWords => ({ t: say(locale), locale, nowMs: NOW });
const plain = (text: string | null | undefined) => (text ?? "").replace(/\u00a0/g, " ");

const STAGES = [{ id: "plan", kind: "run", next: "build", onFail: null }, { id: "build", kind: "run", next: "review", onFail: null }, { id: "review", kind: "run", next: null, onFail: null }];
/** A lane on its Build stage, whose latest attempt is in `attempt`. */
const lane = (state: Pipeline["state"], cursor: string, attempt: string, extra: Partial<Pipeline> = {}): Pipeline => ({
  id: "lane", task: "Lane", taskIds: ["t1"], project: "project-a", state, stateDetail: null, createdAt: iso(300), closedAt: null, srcConversationId: null, branch: "pipeline/lane", baseBranch: "main",
  cursor: { stageId: "build", state: cursor }, stages: STAGES,
  runs: [
    { stageId: "plan", attempts: [{ n: 1, state: "passed", startedAt: iso(200), completedAt: iso(190), conversationId: "conversation_plan" }] },
    { stageId: "build", attempts: [{ n: 1, state: attempt, startedAt: iso(40), completedAt: attempt === "passed" ? iso(3) : null, conversationId: "conversation_build" }] },
  ],
  ...extra,
}) as unknown as Pipeline;

/** The motion comes from the lanes the way the board's model reads it. */
function card(pipelines: Pipeline[], extra: Partial<KanbanCard> = {}): KanbanCard {
  const status = pipelines.length ? "assigned" : "inbox";
  return {
    id: "task:t1", status: "assigned", title: "A task", description: "", needsYou: false, reasons: [], cleared: [], members: [], folded: [], past: [], working: 0, workingSinceMs: null,
    color: null, icon: null, priority: "normal", holdsSeat: false, holdTarget: null, task: { id: "t1", status: "assigned" } as BoardTask, motion: taskMotion({ status, needsYou: false, working: extra.working ?? 0, inFlight: false, laneWait: lanesWait(pipelines), pipelines } as Parameters<typeof taskMotion>[0], NOW),
    pipelines: pipelines.map((pipeline) => summarizePipeline(pipeline)),
    ...extra,
  } as unknown as KanbanCard;
}
const places = (pipeline: Pipeline) => laneChain(summarizePipeline(pipeline)).map((place) => `${place.at}:${place.halt ?? place.chip!.stage.id}`);
const faceOf = (of: KanbanCard, locale: "en" | "uk" = "en") => cardFace(words(locale), of, cardState(of, NOW / 1000));

test("a conversation at its account's limit says which account and when the window reopens, unless somebody works", () => {
  const walled = [{ file: { path: "/fixture/walled.jsonl", mtime: NOW / 1000 - 60, rateLimit: { source: "account", accountId: "Main", window: "session", resetAt: NOW / 1000 + 3600 } }, working: false }] as unknown as KanbanCard["members"];
  const line = plain(faceOf(card([], { members: walled })).line);
  expect(line).toStartWith("Main resets ");
  expect(line).toMatch(/\d\d:\d\d$/);
  expect(plain(faceOf(card([], { members: walled, working: 1 })).line)).not.toContain("Main");
});

test("a stop no kind names says the engine's note, and an agent's note stays news", () => {
  const stopped = lane("needs_decision", "needs_decision", "needs_decision", { stateDetail: "account hidden: an account is hidden" });
  const said = (author: object, cardText: string) => faceOf(card([stopped], { task: { id: "t1", status: "assigned", note: { text: cardText, author, updatedAt: iso(1) } } as unknown as BoardTask })).lane!.line;
  expect(said({ kind: "orchestrator" }, "Account hidden — reassign the stage.")).toBe("Account hidden — reassign the stage");
  expect(said({ kind: "agent", conversationId: "conversation_a" }, "Almost there")).toBe("Stopped");
  expect(said({ kind: "orchestrator", conversationId: "conversation_seat" }, "Read the log")).toBe("Stopped");
  const spent = lane("needs_decision", "needs_decision", "needs_decision", { stateDetail: "publishing the passed stage failed" });
  expect(faceOf(card([spent], { task: { id: "t1", status: "assigned", note: { text: "Publication is blocked.", author: { kind: "orchestrator" }, updatedAt: iso(1) } } as unknown as BoardTask })).lane!.line).toBe("The branch could not be published");
});

test("the chain stands on the stage at work, and on a place of its own wherever no agent works", () => {
  expect(places(lane("running", "running", "running"))).toEqual(["past:plan", "here:build", "ahead:review"]);
  /* Paused before its agent finished, the stage is still ahead; paused while its commit is taken, it is behind. */
  expect(places(lane("paused", "running", "running"))).toEqual(["past:plan", "here:paused", "ahead:build", "ahead:review"]);
  expect(places(lane("paused", "committing", "passed"))).toEqual(["past:plan", "past:build", "here:paused", "ahead:review"]);
  expect(places(lane("running", "committing", "passed"))).toEqual(["past:plan", "past:build", "here:publishing", "ahead:review"]);
  expect(places(lane("running", "committing", "passed", { stateDetail: cpuQueueDetail(2, 7 * 60_000) }))).toEqual(["past:plan", "past:build", "here:cpu-queue", "ahead:review"]);
});

test("a paused lane says for how long beside the pause and by whom after it, and its card is neither working nor asking", () => {
  const face = faceOf(card([lane("paused", "committing", "passed", { pausedAt: iso(12), pause: { at: iso(12), actor: { kind: "operator" } } } as unknown as Partial<Pipeline>)]));
  expect(face.doing).toBe("pause");
  expect([plain(face.lane!.stand), plain(face.lane!.line)]).toEqual(["Paused for 12m", "By you"]);
  /* A pause from before pauses kept their author says that nobody is on record. */
  const unknown = lane("paused", "running", "running", { pausedAt: iso(3) });
  expect(["en", "uk"].map((locale) => { const { stand, line } = faceOf(card([unknown]), locale as "en" | "uk").lane!; return [plain(stand), plain(line)]; }))
    .toEqual([["Paused for 3m", "No record of who paused it"], ["На паузі 3 хв", "Автор паузи невідомий"]]);
});

test("a finished builder says what holds its commit: the publication, or the CPU queue with the place and the wait", () => {
  const publishing = faceOf(card([lane("running", "committing", "passed")]));
  expect([publishing.doing, plain(publishing.lane!.line)]).toEqual(["publish", "Started 3m ago"]);
  const queued = card([lane("running", "committing", "passed", { stateDetail: cpuQueueDetail(2, 7 * 60_000) })]);
  expect([faceOf(queued).doing, plain(faceOf(queued).lane!.line)]).toEqual(["queue", "Place 2, waiting 7m"]);
  expect(plain(faceOf(queued, "uk").lane!.line)).toContain("2");
});

test("only a stage at work gives the running tone, with how long it has worked", () => {
  const face = faceOf(card([lane("running", "running", "running")], { working: 1 }));
  expect([face.doing, plain(face.lane!.line), face.line]).toEqual(["run", "At work for 40m", null]);
  expect(face.facts.length).toBeLessThanOrEqual(3);
});

test("a card with several lanes draws the one its state is about; a card with none says its state on a line", () => {
  const paused = lane("paused", "running", "running", { id: "second" });
  const both = faceOf(card([paused, lane("running", "running", "running")], { working: 1 }));
  expect([both.lane!.summary.pipeline.id, both.doing]).toEqual(["lane", "run"]);
  const none = card([]);
  expect([faceOf(none).lane, faceOf(none).line]).toEqual([null, en("boardCard.notStarted")]);
});

test("an overdue date is a few words at the end of the state line and changes no tone", () => {
  const task = { id: "t1", status: "assigned", dueAt: iso(3 * 24 * 60), dueTz: "UTC" } as BoardTask;
  const late = faceOf(card([lane("running", "running", "running")], { working: 1, task }));
  expect(late.doing).toBe("run");
  expect(plain(late.lane!.line)).toMatch(/^At work for 40m, .*18/);
});

test("the column's bar counts each card by its own dot, and a quiet card in no share", () => {
  const cards = [card([lane("running", "running", "running")], { working: 1 }), card([lane("running", "committing", "passed")]), card([lane("paused", "running", "running")]), card([])];
  expect(columnShares(cards, NOW / 1000)).toEqual([{ id: "run", count: 1 }, { id: "wait", count: 1 }, { id: "pause", count: 1 }]);
  for (const entry of cards) expect(cardDoing(entry, cardState(entry, NOW / 1000))).toBe(faceOf(entry).doing);
  expect(columnShares([], NOW / 1000)).toEqual([]);
});

const heard: string[] = [];
const ports: CardMenuPorts = {
  act: (_pipeline, act) => heard.push(act.action), openStages: () => heard.push("stages"), rename: () => heard.push("rename"), describe: () => heard.push("describe"),
  colour: (color) => heard.push(`colour:${color}`), icon: () => heard.push("icon"), move: (status) => heard.push(`move:${status}`), hold: () => heard.push("hold"),
  priority: (priority) => heard.push(`priority:${priority}`), flag: (on) => heard.push(`flag:${on}`), hide: () => heard.push("hide"),
};
const menu = (of: KanbanCard) => cardMenuGroups({ t: en, card: of, lead: of.pipelines[0]?.pipeline ?? null, busy: () => null, ports });
const flat = (rows: readonly MenuRow[]): MenuRow[] => rows.flatMap((row) => [row, ...flat(row.inside ?? [])]);

test("the card's menu holds everything that left the card, the pipeline first and what takes the card away last", () => {
  const groups = menu(card([lane("needs_decision", "running", "failed")]));
  expect(groups.map((group) => [group.id, group.rows.map((row) => row.id)])).toEqual([
    ["lane", ["pause", "stages", "again"]],
    ["task", ["rename", "describe", "look", "move"]],
    ["away", ["hide", "close"]],
  ]);
  const ids = flat(groups.flatMap((group) => group.rows)).map((row) => row.id);
  expect(ids).toEqual(expect.arrayContaining(["icon", "colour:none", "status:inbox", "status:done", "hold", "priority:high", "priority:low"]));
  /* The column names the card's own status, so «Move» offers the other three. */
  expect(ids).not.toContain("status:assigned");
  heard.length = 0;
  for (const row of flat(groups.flatMap((group) => group.rows))) if (!row.disabled) row.onSelect?.();
  expect(heard).toEqual(expect.arrayContaining(["stages", "rename", "describe", "icon", "move:blocked", "hold", "priority:high", "hide", "close"]));
});

test("an open track keeps actions which are absent from its header and stage list", () => {
  const of = card([lane("running", "running", "running")]);
  const actions = (unfolded: boolean) => flat(cardMenuGroups({ t: en, card: of, lead: of.pipelines[0]!.pipeline, unfolded, busy: () => null, ports })
    .flatMap(group => group.rows)).map(row => row.id);
  const closed = actions(false);
  expect(closed).toContain("pause");
  expect(closed).toContain("stages");
  expect(actions(true)).toEqual(closed.filter(action => action !== "pause" && action !== "stages"));
  of.pipelines[0]!.pipeline.state = "needs_decision";
  expect(actions(true)).toContain("pause");
  expect(actions(true)).toEqual(actions(false).filter(action => action !== "stages"));
});

test("a task with no conversation starts its first agent from the card's menu, and any other from the large window", () => {
  const add = { ...ports, addAgent: () => { heard.push("addAgent"); } };
  const rows = (of: KanbanCard, using: CardMenuPorts) => flat(cardMenuGroups({ t: en, card: of, lead: null, busy: () => null, ports: using }).flatMap((group) => group.rows));
  const row = rows(card([], { conversations: 0 }), add).find((one) => one.id === "addAgent");
  heard.length = 0;
  row?.onSelect?.();
  expect(heard).toEqual(["addAgent"]);
  expect(rows(card([], { conversations: 2 }), add).some((one) => one.id === "addAgent")).toBe(false);
  expect(rows(card([], { conversations: 0 }), ports).some((one) => one.id === "addAgent")).toBe(false);
});

test("a paused lane offers Resume, an ended one only its stages, and a card with no pipeline no lane group", () => {
  expect(menu(card([lane("paused", "running", "running")]))[0]!.rows[0]!.id).toBe("resume");
  expect(menu(card([lane("closed", "pending", "passed", { closedAt: iso(5) })]))[0]!.rows.map((row) => row.id)).toEqual(["stages"]);
  expect(menu(card([])).map((group) => group.id)).toEqual(["task", "away"]);
});

test("a card with several pipelines names each in its menu, its own actions under its name", () => {
  const second = lane("paused", "running", "running", { id: "second", task: "Refund" });
  const ended = lane("closed", "pending", "passed", { id: "over", closedAt: iso(5) });
  const of = card([lane("running", "running", "running"), second, ended]);
  const groups = menu(of);
  expect(groups[0]!.rows.map((row) => [row.id, row.label])).toEqual([["lane:lane", "Lane"], ["lane:second", "Refund"]]);
  expect(groups[0]!.rows[0]!.inside!.map((row) => row.id)).toEqual(expect.arrayContaining(["pause", "stages", "close"]));
  expect(groups[0]!.rows[1]!.inside!.map((row) => row.id)).toEqual(expect.arrayContaining(["resume", "stages", "close"]));
  /* No action of a pipeline stands outside its name, and each reaches the pipeline it is under. */
  expect(groups.at(-1)!.rows.map((row) => row.id)).toEqual(["hide"]);
  const reached: string[] = [];
  const named = cardMenuGroups({ t: en, card: of, lead: of.pipelines[0]!.pipeline, busy: (pipeline) => (pipeline.id === "lane" ? "pause" : null), ports: { ...ports, act: (pipeline, act) => reached.push(`${pipeline.id}:${act.action}`) } })[0]!.rows;
  expect(named[0]!.inside!.find((row) => row.id === "pause")!.disabled).toBe(true);
  named[1]!.inside!.find((row) => row.id === "resume")!.onSelect!();
  named[1]!.inside!.find((row) => row.id === "close")!.onSelect!();
  expect(reached).toEqual(["second:resume", "second:close"]);
});

test("a stopped merge keeps its chain on the card, so the menu names it beside the pipeline at work", () => {
  const merged = lane("completed", "pending", "passed", { id: "swap", task: "Search index", closedAt: iso(20), merge: { state: "blocked", prNumber: 12, reason: "conflicts", blockedAt: iso(10) } } as unknown as Partial<Pipeline>);
  const of = card([merged, lane("running", "running", "running", { id: "refresh", task: "Refresh" })]);
  const drawn = cardLanes(words(), of, faceOf(of)).chains.map((chain) => chain.summary.pipeline.id);
  const rows = menu(of)[0]!.rows;
  expect(rows.map((row) => row.id).sort()).toEqual(drawn.map((id) => `lane:${id}`).sort());
  expect(drawn).toContain("swap");
  const inside = (id: string) => rows.find((row) => row.id === `lane:${id}`)!.inside!.map((row) => row.id);
  expect(inside("refresh")).toEqual(expect.arrayContaining(["pause", "stages", "close"]));
  /* It has ended, so there is nothing to hold or close, and its answers stand under its name. */
  expect(inside("swap")).toContain("stages");
  expect(inside("swap")).not.toContain("close");
});

/** A lane that passed every stage and whose merge then stopped. */
const mergeStop = (reason: string, owner: "seat" | null, extra: Partial<Pipeline> = {}): Pipeline => {
  const stopped = lane("completed", "pending", "passed", { closedAt: iso(20), cursor: null, merge: { state: "blocked", prNumber: 12, reason, blockedAt: iso(10), updatedAt: iso(10), updates: [] }, ...extra } as unknown as Partial<Pipeline>);
  if (owner) stopped.attentionRoute = { key: laneRouteKey(stopped, "lane-merge"), owner, seat: "conversation_seat" } as Pipeline["attentionRoute"];
  return stopped;
};

test("a stopped merge is a short state, then its reason and whose turn it is, and the word stands once", () => {
  const said = (reason: string, owner: "seat" | null, locale: "en" | "uk" = "en") => { const { stand, line } = faceOf(card([mergeStop(reason, owner)]), locale).lane!; return [plain(stand), plain(line)]; };
  expect(said("conflict with the base branch", "seat")).toEqual(["Merge stopped 10m ago", "PR #12, conflict with the base branch. The orchestrator is on it"]);
  expect(said("conflict with the base branch", "seat", "uk")).toEqual(["Мердж зупинено 10 хв тому", "PR #12, конфлікт з базовою гілкою. Оркестратор розбирається"]);
  expect(said("conflict with the base branch", null)[1]).toBe("PR #12, conflict with the base branch");
  /* GitHub's refusal keeps its own words, and a reason written as a sentence stays one. */
  expect(said("GitHub refused the merge: head moved", null)[1]).toBe("PR #12, GitHub refused it: head moved");
  expect(said("the refresh was closed; finish the resolution review before retrying the merge", "seat", "uk")[1]).toBe("PR #12. Оновлення закрили до злиття PR. Оркестратор розбирається");
});

test("the heading tells of a merge that stands stopped, so the news does not; one that went on stays news", () => {
  const event = (kind: ChronologyEntry["kind"], minutesAgo: number) => ({ key: kind, kind, atMs: NOW - minutesAgo * 60_000, pipelineId: "lane" }) as unknown as ChronologyEntry;
  const entries = [event("merge-queued", 20), event("merge-stopped", 10)];
  expect(cardNews(entries, undefined, [mergeStop("conflict with the base branch", null)])).toEqual({ news: [], routine: 2 });
  const merged = mergeStop("", null, { merge: { state: "merged", prNumber: 12, mergedAt: iso(1) } } as unknown as Partial<Pipeline>);
  expect(cardNews(entries, undefined, [merged]).news.map((item) => item.key)).toEqual(["merge-stopped", "merge-queued"]);
});

test("a pipeline named as its task is «the task's pipeline» in the menu, and the others keep their names", () => {
  const of = card([lane("running", "running", "running", { task: "A task" }), lane("paused", "running", "running", { id: "second", task: "Refund" })]);
  expect(menu(of)[0]!.rows.map((row) => row.label)).toEqual([en("boardCard.taskLane"), "Refund"]);
});

test("a column's menu carries its width, the pin and the bulk hide, and never opens empty", () => {
  const column = { widen() {}, narrow() {}, keepWide() {}, hide() {}, showHidden() {} };
  const ids = (input: Partial<Parameters<typeof columnMenuGroups>[0]>) => columnMenuGroups({ t: en, width: null, hide: null, hidden: 0, ports: column, ...input })[0]!.rows.map((row) => row.id);
  expect(ids({ width: { wide: false, pinned: false, byDefault: false }, hide: { kind: "finished", count: 2, kept: 0 } })).toEqual(["widen", "keepWide", "hideFinished"]);
  expect(ids({ width: { wide: true, pinned: true, byDefault: false } })).toEqual(["narrow", "keepWide"]);
  expect(ids({ width: { wide: true, pinned: null, byDefault: true }, hide: { kind: "idle", count: 0, kept: 0 } })).toEqual(["hideIdle"]);
  expect(ids({})).toEqual(["showHidden"]);
});

test("the news holds the two newest events worth telling, the agent's note among them, and counts the rest", () => {
  const entry = (kind: ChronologyEntry["kind"], minutesAgo: number) => ({ key: `${kind}:${minutesAgo}`, kind, atMs: NOW - minutesAgo * 60_000 }) as unknown as ChronologyEntry;
  const entries = [entry("task-created", 300), entry("attempt-failed", 60), entry("merge-stopped", 20), entry("attempt-passed", 5)];
  const { news, routine } = cardNews(entries, { text: "Waits for the second run", updatedAt: iso(30) } as never);
  expect(news.map((item) => item.key)).toEqual(["merge-stopped:20", "note"]);
  expect(routine).toBe(3);
});

test("a run that sent the work back is no news, and one that failed says which try it was", () => {
  const sent = lane("running", "running", "running", { runs: [
    { stageId: "review", attempts: [{ n: 1, state: "failed", startedAt: iso(80), completedAt: iso(70), verdict: { status: "fail" } }, { n: 2, state: "failed", startedAt: iso(30), completedAt: iso(20) }] },
    { stageId: "build", attempts: [{ n: 1, state: "passed", startedAt: iso(120), completedAt: iso(90) }, { n: 2, state: "passed", startedAt: iso(69), completedAt: iso(31), activatedBy: { edge: "fail", stageId: "review", attempt: 1 } }] },
  ] } as unknown as Partial<Pipeline>);
  const failed = (attempt: number, minutesAgo: number) => ({ key: `failed:${attempt}`, kind: "attempt-failed", atMs: NOW - minutesAgo * 60_000, pipelineId: "lane", stageId: "review", attempt, past: { kind: "attempt", of: 2, ordinal: attempt } }) as unknown as ChronologyEntry;
  const { news, routine } = cardNews([failed(1, 70), failed(2, 20)], undefined, [sent]);
  expect([news.map((item) => item.key), routine]).toEqual([["failed:2"], 1]);
  expect(newsText(en, news[0]!.entry!, sent)).toBe("Review try 2 failed");
});

test("words after a colon lose the capital of an ordinary word and keep a name's", () => {
  expect(goingOn("Reject requests without a signature?", "en")).toBe("reject requests without a signature?");
  expect(goingOn("Відхиляти запити", "uk")).toBe("відхиляти запити");
  for (const kept of ["PR #12, still running", "GitHub answered", "Delegatus restarted", "New York time", "I cannot tell", "3 findings"]) expect(goingOn(kept, "en")).toBe(kept);
});

test("whatever stopped a lane, the orchestrator on it is one state with one colour, in the column's bar too", () => {
  for (const detail of ["publishing the passed stage failed", "stopped"]) {
    const stopped = lane("needs_decision", "needs_decision", "needs_decision", { stateDetail: detail });
    stopped.attentionRoute = { key: laneRouteKey(stopped, "lane-decision"), owner: "seat", seat: "conversation_seat" } as Pipeline["attentionRoute"];
    const of = card([stopped]);
    expect(cardState(of, NOW / 1000)?.owner).toBe("seat");
    expect([faceOf(of).doing, columnShares([of], NOW / 1000)]).toEqual(["fix", [{ id: "fix", count: 1 }]]);
  }
});

test("a chain lies down only on a card with a line's room for every name", () => {
  const short = [{ name: "Build", here: false }, { name: "Review", here: true }];
  expect(chainRoom(short)).toBe(400);
  expect(chainRoom([...short, ...short, ...short])).toBeGreaterThan(400);
  /* Seven short stages stand in one line on the card a 1440 px window gives, six on the one at 1024. */
  const chain = (names: string[], here: string) => names.map((name) => ({ name, here: name === here }));
  expect(chainRoom(chain(["Plan", "Design", "Critic", "Build", "Review", "Fix", "Verify"], "Build"))).toBeLessThanOrEqual(536);
  expect(chainRoom(chain(["Plan", "Design", "Critic", "Build", "Review", "Verify"], "Build"))).toBe(400);
  /* A lane at its last place keeps a readable line under that place. */
  expect(chainRoom(chain(["Plan", "Design", "Critic", "Build", "Fix"], "Fix"))!).toBeGreaterThan(chainRoom(chain(["Fix", "Plan", "Design", "Critic", "Build"], "Fix"))! - 1);
  expect(chainRoom(Array(12).fill({ name: "A stage with a long name", here: false }))).toBeNull();
});

test("the menu stands beside its card, on the side that has room, inside the board", () => {
  const board = { left: 200, right: 1440 };
  const at = (left: number, right: number) => menuBeside({ left, right, top: 300, bottom: 420 }, board);
  expect(at(480, 1000)).toMatchObject({ left: 1002, width: 320 });
  /* With no room after the card it goes before it, as narrow as the room there, and the card stays in view. */
  expect(at(1180, 1430)).toMatchObject({ left: 858, width: 320 });
  expect(menuBeside({ left: 556, right: 1036, top: 300, bottom: 420 }, { left: 248, right: 1024 })).toEqual({ left: 256, top: 300, width: 298 });
  for (const [left, right] of [[200, 460], [480, 1000], [1000, 1200], [1180, 1430]] as const) {
    const spot = at(left, right);
    expect(spot.left).toBeGreaterThanOrEqual(board.left);
    expect(spot.left + spot.width).toBeLessThanOrEqual(board.right);
  }
});

const line = (top: number, bottom: number, extra: Partial<{ left: number; right: number; kept: boolean; title: boolean }> = {}) => ({ left: 20, right: 200, top, bottom, kept: false, title: false, ...extra });

test("an edge moves to the gap between lines, never through one", () => {
  const lines = [line(100, 114), line(116, 130)];
  expect(edgeAbove(140, lines)).toBe(140);
  expect(edgeAbove(120, lines)).toBe(96);
});

test("the dot's popover takes empty space, else covers whole lines, and never the state it explains", () => {
  const dot = { left: 20, right: 28, top: 60, bottom: 68 };
  const room = { left: 0, right: 300, top: 0, bottom: 160 };
  const state = line(56, 72, { left: 34, right: 200, kept: true });
  const sizes = [{ row: false, width: 120, height: 40 }];
  const open = popoverPlace(dot, room, [state], sizes)!;
  expect(open.box.top >= state.bottom || open.box.bottom <= state.top).toBe(true);
  /* With text everywhere it covers whole lines. */
  const text = [line(4, 18), line(22, 36), line(80, 94), line(98, 112), line(116, 130), line(134, 148)];
  const over = popoverPlace(dot, room, [state, ...text], sizes)!;
  for (const under of text) {
    const apart = under.bottom <= over.box.top || under.top >= over.box.bottom;
    expect(apart || (under.top >= over.box.top && under.bottom <= over.box.bottom)).toBe(true);
  }
  expect(over.box.top >= state.bottom || over.box.bottom <= state.top).toBe(true);
  /* Nowhere to stand without covering the state: no place. */
  expect(popoverPlace(dot, { ...room, top: 50, bottom: 80 }, [state], sizes)).toBeNull();
});

test("a column's menu is as wide as a narrow column, and hangs from its ⋯ on a wide one", () => {
  const board = { left: 200, right: 1440 };
  const button = { left: 508, right: 532, top: 160, bottom: 184 };
  expect(menuUnder(button, { left: 264, right: 544 }, board)).toEqual({ left: 264, top: 188, width: 280 });
  expect(menuUnder({ ...button, left: 1012, right: 1036 }, { left: 556, right: 1036 }, board)).toEqual({ left: 800, top: 188, width: 236 });
});

test("a card whose own line asks says it once: its lane adds no second «needs your answer»", () => {
  const asked = lane("needs_decision", "running", "failed", { attentionRoute: undefined });
  const task = { id: "t1", status: "assigned", prototypeReview: { latestReviewId: "r1", waitingReviewId: "r1", title: "Keep the banner?", rounds: 1, createdAt: iso(5) } } as unknown as BoardTask;
  const face = faceOf(card([asked], { task, needsYou: true }));
  expect(face.doing).toBe("ask");
  expect(face.line).toContain("Keep the banner?");
  expect(face.lane?.line ?? "").not.toContain(en("cardState.you.plain"));
});

test("a card another machine runs says how that machine's lane stands, and works only on a fresh picture", () => {
  const row = (state: string, extra: object = {}) => ({ k: "l:1", p: "project-a", tk: ["t1"], s: state, at: NOW - 240_000, peer: "Stage", install: "stage", stale: false, asOf: NOW - 3_600_000,
    g: [{ id: "build", st: "passed", n: 1 }, { id: "review", st: state === "needs_decision" ? "needs_decision" : "running", n: 1, fc: 2 }, { id: "ship", st: "pending" }], ...extra });
  const say = (...lanes: object[]) => remoteFace(words(), { host: "Stage", lanes: lanes as never }, "A task");
  const works = say(row("completed", { at: NOW }), row("running"))!;
  expect(works.places.map((place) => `${place.at}:${place.key}`)).toEqual(["past:build", "here:review", "ahead:ship"]);
  expect([works.doing, plain(works.line)]).toEqual(["run", "At work for 4m"]);
  const asks = say(row("needs_decision"))!;
  expect(asks.doing).toBe("wait");
  expect(asks.line).toContain("2 findings");
  const old = say(row("running", { stale: true }))!;
  expect(old.doing).toBe("wait");
  expect(old.line).toContain("As of ");
  expect(say(row("completed"))!.doing).toBe("done");
  expect(say()).toBeNull();
});

test("a conversation no task holds says how its last turn ended, never that it has not started", () => {
  const talk = (state: string) => faceOf(card([], { task: null, motion: { key: "not-started" }, members: [{ state, file: { path: "/fixture/talk.jsonl", mtime: NOW / 1000 - 2_220 }, working: false }] } as unknown as Partial<KanbanCard>));
  expect([talk("stalled").doing, plain(talk("stalled").line)]).toEqual(["fail", "Stalled · 37m ago"]);
  expect([talk("done").doing, plain(talk("done").line)]).toEqual(["done", "Done · 37m ago"]);
  expect(talk("returned").doing).toBe("done");
  expect(talk("killed").doing).toBe("fail");
});

test("stage progress omits early closure and repair branches and reopens a returned review", () => {
  const work = lane("running", "running", "running");
  const early = lane("closed", "running", "passed", { cursor: null });
  const progress = (...rows: Pipeline[]) => taskStageProgress(rows.map(row => summarizePipeline(row)));
  expect(progress(work, early)).toEqual({ passed: 1, total: 3 });
  work.runs[0]!.attempts[0]!.state = "skipped";
  expect(progress(work, work)).toEqual({ passed: 2, total: 6 });
  const back = lane("running", "running", "passed");
  back.stages = [...back.stages.map(stage => stage.id === "build" ? { ...stage, onFail: { to: "repair", maxRounds: 2 } } : stage),
    { ...back.stages[0]!, id: "repair", next: "build" }];
  const activatedBy = { edge: "fail" as const, stageId: "build", attempt: 1 };
  back.cursor = { stageId: "repair", state: "running", input: null, activatedBy };
  back.runs.push({ stageId: "repair", attempts: [{ ...back.runs[1]!.attempts[0]!, activatedBy, state: "running", completedAt: null }] });
  expect(progress(back)).toEqual({ passed: 1, total: 3 });
});
