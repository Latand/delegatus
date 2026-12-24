import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PrototypeReviewRound, PublishPrototypeInput } from "@/lib/prototypeReview/types";
import {
  claudeAccountDecisionsPath, claudeAccountWaitReason, closeClaudeAccountDecisions, normalizeClaudeAccountDecisionRow,
  claudeSeatLimitEpisode, endClaudeSeatLimitEpisodes, readClaudeAccountDecisions, requestClaudeAccountDecision, CLAUDE_ACCOUNT_DECISION_ROWS_LIMIT, mutateClaudeAccountDecisions,
  type ClaudeAccountDecisionRow, type ClaudeAccountWork,
} from "./claudeAccountDecisions";
import {
  claudeAccountChoiceFrom, claudeAccountDecisionForm, tickClaudeAccountDecisions, CLAUDE_ACCOUNT_QUESTION,
  type ClaudeAccountDecisionPorts,
} from "./claudeAccountDecisionForms";

const NOW = Date.parse("2026-12-19T10:00:00Z");
const RESET = Math.floor(Date.parse("2026-12-19T14:00:00Z") / 1_000);
let root: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-account-decisions-"));
  process.env.LLV_STATE_DIR = root;
});
afterEach(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

const stage = (attempt = 1): ClaudeAccountWork => ({ kind: "stage", project: "repo-fixture", pipelineId: "pipe-1", stageId: "build", attempt, title: "Fix the board" });
const seat: ClaudeAccountWork = { kind: "seat", project: "repo-fixture", seatEpoch: 4, conversationId: "conversation_seat", episode: "obligation-1" };
const launch: ClaudeAccountWork = { kind: "launch", project: "repo-fixture", requesterConversationId: "conversation_agent", title: "Review it" };

test("a seat's quota episode outlives the operator's answer and ends only on its own evidence", () => {
  const limit: ClaudeAccountWork = { ...seat, refusedAt: NOW - 5 } as ClaudeAccountWork;
  requestClaudeAccountDecision({ work: limit, accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW });
  requestClaudeAccountDecision({ work: { ...seat, episode: "sign-in" } as ClaudeAccountWork, accountId: "account-a", problem: "login", now: NOW });
  requestClaudeAccountDecision({ work: { ...limit, project: "repo-other" } as ClaudeAccountWork, accountId: "account-a", problem: "limit", now: NOW });
  mutateClaudeAccountDecisions(rows => { rows[0]!.state = "answered"; });
  const answeredAt = (at: number) => endClaudeSeatLimitEpisodes(["repo-fixture"], (_work, _account, refusedAt) => at > refusedAt, "answered", NOW);
  answeredAt(NOW - 5);
  expect(claudeSeatLimitEpisode("conversation_seat", "account-a")).toMatchObject({ episode: "obligation-1", refusedAt: NOW - 5 });
  expect(claudeSeatLimitEpisode("conversation_seat", "account-b")).toBeNull();
  answeredAt(NOW - 4);
  expect(readClaudeAccountDecisions().map(row => row.state)).toEqual(["closed", "requested", "requested"]);
});

test("one episode records one request; a later attempt is a new episode", () => {
  const first = requestClaudeAccountDecision({ work: stage(), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW })!;
  expect(first).toMatchObject({ state: "requested", accountId: "account-a", problem: "limit", resetsAt: RESET });
  for (let repeat = 0; repeat < 3; repeat++) {
    expect(requestClaudeAccountDecision({ work: stage(), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW + repeat })!.key).toBe(first.key);
  }
  expect(readClaudeAccountDecisions()).toHaveLength(1);
  requestClaudeAccountDecision({ work: stage(2), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW });
  expect(readClaudeAccountDecisions()).toHaveLength(2);
});

test("a refused launch adds no second form while one for the same project and account is open", () => {
  expect(requestClaudeAccountDecision({ work: launch, accountId: "account-a", problem: "login", now: NOW })).not.toBeNull();
  expect(requestClaudeAccountDecision({ work: { ...launch, title: "Another launch" }, accountId: "account-a", problem: "login", now: NOW })).toBeNull();
  expect(readClaudeAccountDecisions()).toHaveLength(1);
  closeClaudeAccountDecisions(work => work.kind === "launch", "answered", NOW);
  // The closed row keeps its key: the same launch never asks twice; a new one does.
  expect(requestClaudeAccountDecision({ work: launch, accountId: "account-a", problem: "login", now: NOW })!.state).toBe("closed");
  expect(requestClaudeAccountDecision({ work: { ...launch, title: "Another launch" }, accountId: "account-a", problem: "login", now: NOW })!.state).toBe("requested");
  expect(readClaudeAccountDecisions()).toHaveLength(2);
});

test("the reader accepts every row each writer stores and drops malformed rows", () => {
  requestClaudeAccountDecision({ work: stage(), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW });
  requestClaudeAccountDecision({ work: seat, accountId: "account-a", problem: "login", now: NOW });
  requestClaudeAccountDecision({ work: launch, accountId: "account-b", problem: "limit", now: NOW });
  closeClaudeAccountDecisions(work => work.kind === "seat", "recovered", NOW);
  mutateClaudeAccountDecisions(rows => {
    Object.assign(rows[0]!, { state: "answered", reviewId: "pr_0123456789abcdef0123456789abcdef",
      options: [{ kind: "wait" }, { kind: "move", accountId: "account-b" }], choice: { kind: "move", accountId: "account-b", at: new Date(NOW).toISOString() },
      outcome: { ok: true, detail: "moved", at: new Date(NOW).toISOString() } });
  });
  const raw = JSON.parse(fs.readFileSync(claudeAccountDecisionsPath(), "utf8")) as { rows: unknown[] };
  expect(raw.rows).toHaveLength(3);
  for (const row of raw.rows) expect(normalizeClaudeAccountDecisionRow(row)).toEqual(row as ClaudeAccountDecisionRow);
  fs.writeFileSync(claudeAccountDecisionsPath(), JSON.stringify({ version: 1, rows: [...raw.rows, { version: 1, key: "x" }, null,
    { ...(raw.rows[0] as object), choice: { kind: "move" } }] }));
  expect(readClaudeAccountDecisions()).toHaveLength(3);
});

test("the file stays bounded: settled rows leave first, open rows stay", () => {
  for (let index = 0; index < CLAUDE_ACCOUNT_DECISION_ROWS_LIMIT + 5; index++) {
    requestClaudeAccountDecision({ work: stage(index + 1), accountId: "account-a", problem: "limit", now: NOW });
    if (index < 10) closeClaudeAccountDecisions(work => work.kind === "stage" && work.attempt === index + 1, "done", NOW);
  }
  const rows = readClaudeAccountDecisions();
  expect(rows).toHaveLength(CLAUDE_ACCOUNT_DECISION_ROWS_LIMIT);
  expect(rows.filter(row => row.state === "requested")).toHaveLength(CLAUDE_ACCOUNT_DECISION_ROWS_LIMIT + 5 - 10);
});

test("the wait reason names the account and the reset in the operator's language", () => {
  expect(claudeAccountWaitReason("limit", "account A", RESET, "uk", "Europe/Kyiv")).toBe(
    "Claude-акаунт «account A» вичерпав ліміт; робота чекає на ньому до скидання 19.12 16:00 (Kyiv). Delegatus не переносить її на інший акаунт сам: рішення у формі.");
  expect(claudeAccountWaitReason("login", "account A", null, "en")).toContain("sign-in is no longer valid");
});

test("the form offers wait or sign-in first and one move per other allowed account", () => {
  const row = requestClaudeAccountDecision({ work: stage(), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW })!;
  const form = claudeAccountDecisionForm(row, { account: "account A", others: [{ id: "account-b", label: "account B" }, { id: "account-c", label: "account C" }] }, "uk", "UTC");
  expect(form.options).toEqual([{ kind: "wait" }, { kind: "move", accountId: "account-b" }, { kind: "move", accountId: "account-c" }]);
  const question = form.input.questions![0]!;
  expect(question).toMatchObject({ id: CLAUDE_ACCOUNT_QUESTION, skippable: false });
  expect(question.options.map(option => option.label)).toEqual(["Чекати на «account A» до 19.12 14:00 (UTC)", "Перенести на акаунт «account B»", "Перенести на акаунт «account C»"]);
  expect(question.options[0]!.recommended).toBe(true);
  const login = claudeAccountDecisionForm({ ...row, problem: "login" }, { account: "account A", others: [] }, "en");
  expect(login.options).toEqual([{ kind: "sign-in" }]);
});

test("only a person's single explicit option names an action", () => {
  const options = [{ kind: "wait" as const }, { kind: "move" as const, accountId: "account-b" }];
  const decided = (decision: Partial<NonNullable<PrototypeReviewRound["decision"]>>) => ({ decision: { chosen: [], comment: "", at: "",
    delivery: { state: "pending" as const, clientMessageId: "m", conversationId: null, text: "" }, ...decision } as PrototypeReviewRound["decision"] });
  const answer = (index: number, extra: object = {}) => [{ questionId: CLAUDE_ACCOUNT_QUESTION, options: [index], ...extra }];
  expect(claudeAccountChoiceFrom({}, options)).toEqual({ choice: null, decided: false });
  expect(claudeAccountChoiceFrom(decided({ decidedBy: { kind: "operator" }, answers: answer(1) as never }), options).choice).toEqual(options[1]);
  expect(claudeAccountChoiceFrom(decided({ decidedBy: { kind: "agent", conversationId: "c" }, answers: answer(1) as never }), options)).toEqual({ choice: null, decided: true });
  expect(claudeAccountChoiceFrom(decided({ decidedBy: { kind: "operator" }, skipped: true, answers: answer(1) as never }), options).choice).toBeNull();
  expect(claudeAccountChoiceFrom(decided({ decidedBy: { kind: "operator" }, answers: answer(1, { customText: "later" }) as never }), options).choice).toBeNull();
});

function fakePorts(overrides: Partial<ClaudeAccountDecisionPorts> = {}) {
  const published: PublishPrototypeInput[] = [];
  const rounds = new Map<string, PrototypeReviewRound>();
  const moves: string[] = [];
  const closed: string[] = [];
  const ports: ClaudeAccountDecisionPorts = {
    now: () => NOW, locale: () => "uk", timeZone: () => "UTC",
    accounts: () => [{ id: "account-a", label: "account A" }, { id: "account-b", label: "account B" }],
    label: id => id === "account-a" ? "account A" : "account B",
    async publish(input, row) {
      published.push(input);
      const round = { id: `pr_${row.key.slice(-32)}`, taskId: null, project: row.work.project, title: input.title, publicationKey: row.key,
        inputDigest: "", source: { conversationId: null }, createdAt: "", variants: [], questions: input.questions } as PrototypeReviewRound;
      rounds.set(round.id, round);
      return round;
    },
    round: id => rounds.get(id),
    closeRound: id => { closed.push(id); },
    telegram: async () => {},
    stillWaiting: () => true,
    async moveStage(row, accountId) { moves.push(`stage:${row.work.stageId}:${accountId}`); return { ok: true, detail: "moved" }; },
    async moveSeat(row, accountId) { moves.push(`seat:${row.work.project}:${accountId}`); return { ok: true, detail: "rotated" }; },
    async tellRequester(row, text) { moves.push(`launch:${row.work.requesterConversationId}:${text.includes("account-b")}`); return { ok: true, detail: "told" }; },
    ...overrides,
  };
  return { ports, published, rounds, moves, closed };
}

const answerRound = (round: PrototypeReviewRound, index: number, kind: "operator" | "legatus" = "operator") => {
  round.decision = { chosen: [], comment: "", at: new Date(NOW).toISOString(),
    decidedBy: kind === "operator" ? { kind: "operator" } : { kind: "legatus", conversationId: "conversation_legatus" } as never,
    answers: [{ questionId: CLAUDE_ACCOUNT_QUESTION, options: [index] }] as never,
    delivery: { state: "pending", clientMessageId: "m", conversationId: null, text: "" } };
};

test("one form per stuck item: published once, never repeated while open, even across a restarted poller", async () => {
  requestClaudeAccountDecision({ work: stage(), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW });
  const fake = fakePorts();
  expect(await tickClaudeAccountDecisions(fake.ports)).toBe(true);
  expect(fake.published).toHaveLength(1);
  // A second poller (the Viewer restarted) reads the same durable row.
  const restarted = fakePorts({ round: fake.ports.round });
  await tickClaudeAccountDecisions(restarted.ports);
  await tickClaudeAccountDecisions(fake.ports);
  requestClaudeAccountDecision({ work: stage(), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW + 1 });
  await tickClaudeAccountDecisions(fake.ports);
  expect(fake.published.length + restarted.published.length).toBe(1);
  expect(readClaudeAccountDecisions()[0]).toMatchObject({ state: "open", options: [{ kind: "wait" }, { kind: "move", accountId: "account-b" }] });
});

test("the operator's move answer moves the stage and the seat through their manual controls, exactly once", async () => {
  requestClaudeAccountDecision({ work: stage(), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW });
  requestClaudeAccountDecision({ work: seat, accountId: "account-a", problem: "login", now: NOW });
  requestClaudeAccountDecision({ work: launch, accountId: "account-a", problem: "login", now: NOW });
  const fake = fakePorts();
  await tickClaudeAccountDecisions(fake.ports);
  for (const round of fake.rounds.values()) answerRound(round, 1);
  await tickClaudeAccountDecisions(fake.ports);
  await tickClaudeAccountDecisions(fake.ports);
  expect(fake.moves.sort()).toEqual(["launch:conversation_agent:true", "seat:repo-fixture:account-b", "stage:build:account-b"]);
  expect(readClaudeAccountDecisions().map(row => row.state)).toEqual(["answered", "answered", "answered"]);
  expect(readClaudeAccountDecisions()[0]!.choice).toMatchObject({ kind: "move", accountId: "account-b" });
});

test("waiting, an agent's answer and a refused move leave the work on its account", async () => {
  requestClaudeAccountDecision({ work: stage(1), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW });
  requestClaudeAccountDecision({ work: stage(2), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW });
  requestClaudeAccountDecision({ work: stage(3), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW });
  const fake = fakePorts({ async moveStage() { return { ok: false, detail: "override-stage refused: not allowed" }; } });
  await tickClaudeAccountDecisions(fake.ports);
  const [wait, agent, refused] = [...fake.rounds.values()];
  answerRound(wait!, 0);
  answerRound(agent!, 1, "legatus");
  answerRound(refused!, 1);
  await tickClaudeAccountDecisions(fake.ports);
  const rows = readClaudeAccountDecisions();
  expect(rows.map(row => [row.choice?.kind ?? null, row.outcome?.ok])).toEqual([["wait", true], [null, true], ["move", false]]);
  expect(rows[2]!.outcome!.detail).toContain("refused");
  expect(fake.moves).toEqual([]);
});

test("work that no longer waits closes its form; a recovered seat's form closes too", async () => {
  requestClaudeAccountDecision({ work: stage(), accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW });
  requestClaudeAccountDecision({ work: seat, accountId: "account-a", problem: "limit", resetsAt: RESET, now: NOW });
  let waiting = true;
  const fake = fakePorts({ stillWaiting: row => row.work.kind === "seat" || waiting });
  await tickClaudeAccountDecisions(fake.ports);
  waiting = false;
  closeClaudeAccountDecisions(work => work.kind === "seat" && work.episode === "obligation-1", "the seat continued", NOW);
  expect(await tickClaudeAccountDecisions(fake.ports)).toBe(false);
  expect(fake.closed).toHaveLength(2);
  await tickClaudeAccountDecisions(fake.ports);
  expect(fake.closed).toHaveLength(2);
  expect(readClaudeAccountDecisions().every(row => row.state === "closed" && row.formClosed)).toBe(true);
});
