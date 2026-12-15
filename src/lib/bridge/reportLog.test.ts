import { fixtureUuid } from "@/lib/testing/fixtureUuid";
import { createHash } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { mutateOperatorAsks, type OperatorAskRecord } from "@/lib/asks/store";
import { setBridgeReports } from "@/lib/projects/settings";

import { readProjectReportLog, reportCardRefs, type ReportLogCard } from "./reportLog";
import { bridgeQuestionsForProject } from "./service";
import { acknowledgeBridgeReports, appendBridgeReports, readBridgeReportLog, BRIDGE_REPORT_PAGE_MAX, openBridgeChannel, pageBridgeReports, readBridgeChannel, resolveBridgeAsks } from "./store";
import type { BridgeReportInput } from "./types";

/* The operator's report log (#2146): one project's bridge reports, newest
   first, paged by seq, and a read that leaves the voice relay's cursor alone.
   Every test runs in its own LLV_STATE_DIR. */

const sandboxes: string[] = [];
const originalStateDir = process.env.LLV_STATE_DIR;

afterEach(() => {
  if (originalStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = originalStateDir;
  for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
});

function sandbox(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-report-log-"));
  sandboxes.push(dir);
  process.env.LLV_STATE_DIR = path.join(dir, "state");
  // Complete first-boot imports before a fixture opens its write transaction.
  readBridgeReportLog();
  readBridgeChannel();
}

const SCOPE = { project: "repo-project-a", seatConversationId: "conversation_seat_a" };

function report(index: number, overrides: Partial<BridgeReportInput> = {}): BridgeReportInput {
  return {
    key: `report-${index}`,
    class: "completed",
    at: new Date(Date.UTC(2026, 8, 24, 8, index)).toISOString(),
    body: `report ${index}`,
    project: SCOPE.project,
    targetSeatConversationId: SCOPE.seatConversationId,
    ...overrides,
  };
}

const NO_CARDS = { knownCards: () => new Map<string, ReportLogCard["kind"]>() };
const inProjectA = (project: string) => project === SCOPE.project;

test("bridge append, replay and project page keep the event's original picture selector", async () => {
  sandbox();
  const { withMaterialFixture } = await import("@/lib/artifact/materialFixture");
  const { preparePictureEvent } = await import("@/lib/reportMedia/event");
  const { reportRecord } = await import("@/lib/reportMedia/lookup");
  const cache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = path.join(process.env.LLV_STATE_DIR!, "cache");
  try {
    await withMaterialFixture(async ({ lane, render, evidence, git }) => {
      const dir = path.join(path.dirname(evidence), "render-" + fixtureUuid(2));
      fs.mkdirSync(dir);
      const bytes = Buffer.from([137,80,78,71,13,10,26,10]);
      const file = path.join(dir, createHash("sha256").update(bytes).digest("hex") + "-0-panel.png");
      const next = Buffer.concat([bytes, Buffer.from("next")]);
      const later = path.join(dir, createHash("sha256").update(next).digest("hex") + "-1-panel.png");
      const publish = async (index: number, file: string) => {
        const mention = await preparePictureEvent([file], performance.timeOrigin + performance.now(), { project: lane.project, conversation: null });
        if (!mention) throw new Error("missing material selector");
        return appendBridgeReports([report(index, { project: lane.project, body: file, materialMention: mention })]);
      };
      await render(file, bytes);
      const foreign = await preparePictureEvent([file], performance.timeOrigin + performance.now(), { project: SCOPE.project, conversation: null });
      expect(reportRecord(file, foreign)).toBeUndefined();
      expect((await publish(1, file)).appended).toHaveLength(1);
      git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "next");
      await render(later, next);
      expect((await publish(1, later)).skipped).toBe(1);
      expect((await publish(2, later)).appended).toHaveLength(1);
      fs.rmSync(dir, { recursive: true });
      const page = readProjectReportLog({ project: lane.project }, NO_CARDS);
      const bySeq = new Map(page.entries.map(row => [row.seq, row.materialMention]));
      expect(bySeq.size).toBe(2);
      // The manager relays byte addresses, without an independent capture key.
      for (const [seq, name] of [[1, file], [2, later]] as const) {
        expect(reportRecord(name, bySeq.get(seq))).toMatchObject({ identity: "addressed", source: { kind: "unknown" } });
      }
      expect(readProjectReportLog({ project: SCOPE.project }, NO_CARDS).entries).toEqual([]);
    });
  } finally {
    if (cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = cache;
  }
});

test("unprepared and unbound reports preserve their terminal outcome across log replay", async () => {
  sandbox();
  const { preparePictureEvent } = await import("@/lib/reportMedia/event");
  const file = path.join(process.env.LLV_STATE_DIR!, "legacy.png");
  const unbound = await preparePictureEvent([file], 0, { project: SCOPE.project, conversation: null });
  expect(unbound).toBe("unavailable-unbound");
  const inputs = [report(1, { body: file }), report(2, { body: file, materialMention: unbound })];
  expect(appendBridgeReports(inputs).appended).toHaveLength(2);
  expect(appendBridgeReports(inputs).skipped).toBe(2);
  const rows = readProjectReportLog({ project: SCOPE.project }, NO_CARDS).entries;
  expect(rows.map(row => row.materialMention).sort()).toEqual(["unavailable-unbound", "unavailable-unprepared"]);
});

test("report authors come from recorded origin, including the actual deputy writer and legacy absence", () => {
  sandbox();
  const origins = [
    { kind: "manager" as const, conversationId: "conversation_old_seat", role: "orchestrator" },
    { kind: "agent" as const, conversationId: "conversation_builder", role: "builder" },
    { kind: "gateway" as const, conversationId: "conversation_voice", role: null },
    { kind: "unidentified" as const, conversationId: null, role: null },
    { kind: "manager" as const, conversationId: "conversation_seat", role: "orchestrator", via: { deputy: "conversation_deputy" } },
  ];
  appendBridgeReports([
    report(0),
    ...origins.map((origin, index) => report(index + 1, { origin, body: "Claimed author: someone else" })),
    report(20, { project: "repo-project-b", targetSeatConversationId: "conversation_other_seat", origin: origins[1] }),
  ]);
  const page = readProjectReportLog({ project: SCOPE.project }, NO_CARDS);
  expect(JSON.parse(JSON.stringify(page)).entries.map((entry: { author?: unknown }) => entry.author)).toEqual([
    { kind: "manager", conversationId: "conversation_deputy", role: "orchestrator" },
    origins[3], origins[2], origins[1], origins[0], undefined,
  ]);
  expect(page.entries).toHaveLength(6);
  // The view never rewrites the historical author to the current seat.
  expect(readBridgeReportLog().reports.find(row => row.seq === 2)?.origin?.conversationId).toBe("conversation_old_seat");
});

test("a page is one project's reports, newest first, and pages back by seq to the start", () => {
  sandbox();
  const inputs: BridgeReportInput[] = [];
  for (let index = 1; index <= 45; index += 1) {
    inputs.push(report(index));
    /* Another project's report between every two of ours. */
    if (index % 2 === 0) inputs.push(report(1000 + index, { project: "repo-project-b", targetSeatConversationId: "conversation_seat_b" }));
  }
  appendBridgeReports(inputs);

  const first = pageBridgeReports({ inProject: inProjectA, limit: 20 });
  expect(first.reports.map((entry) => entry.body)).toEqual(Array.from({ length: 20 }, (_, index) => `report ${45 - index}`));
  expect(first.nextBefore).toBe(first.reports.at(-1)!.seq);

  const second = pageBridgeReports({ inProject: inProjectA, before: first.nextBefore, limit: 20 });
  expect(second.reports.map((entry) => entry.body)).toEqual(Array.from({ length: 20 }, (_, index) => `report ${25 - index}`));
  const third = pageBridgeReports({ inProject: inProjectA, before: second.nextBefore, limit: 20 });
  expect(third.reports.map((entry) => entry.body)).toEqual(["report 5", "report 4", "report 3", "report 2", "report 1"]);
  expect(third.nextBefore).toBeNull();

  /* A page is bounded whatever the caller asks for. */
  expect(pageBridgeReports({ inProject: () => true, limit: 10_000 }).reports).toHaveLength(Math.min(BRIDGE_REPORT_PAGE_MAX, 67));
});

test("reading the log moves no cursor and opens no channel", () => {
  sandbox();
  appendBridgeReports([report(1), report(2), report(3)]);
  expect(readBridgeChannel(SCOPE)).toBeNull();
  readProjectReportLog({ project: SCOPE.project }, NO_CARDS);
  expect(readBridgeChannel(SCOPE)).toBeNull();

  openBridgeChannel("root_report_log", new Date(), SCOPE);
  acknowledgeBridgeReports(1, new Date(), SCOPE);
  const page = readProjectReportLog({ project: SCOPE.project }, NO_CARDS);
  expect(page.entries.map((entry) => entry.seq)).toEqual([3, 2, 1]);
  expect(readBridgeChannel(SCOPE)?.managerReportCursor).toBe(1);
});

test("the read carries the setting, the GitHub repository and a revision that answers unchanged", () => {
  sandbox();
  appendBridgeReports([report(1)]);
  const first = readProjectReportLog({ project: SCOPE.project }, NO_CARDS);
  expect(first).toMatchObject({ ok: true, project: SCOPE.project, bridgeReports: true, github: null, nextBefore: null });
  expect(first.entries).toHaveLength(1);

  const again = readProjectReportLog({ project: SCOPE.project, since: first.revision }, NO_CARDS);
  expect(again.unchanged).toBe(true);
  expect(again.entries).toEqual([]);

  appendBridgeReports([report(2)]);
  const moved = readProjectReportLog({ project: SCOPE.project, since: first.revision }, NO_CARDS);
  expect(moved.unchanged).toBeUndefined();
  expect(moved.entries.map((entry) => entry.body)).toEqual(["report 2", "report 1"]);

  /* Off, the reports already stored are kept and still read. */
  setBridgeReports(SCOPE.project, false, "operator");
  const off = readProjectReportLog({ project: SCOPE.project }, NO_CARDS);
  expect(off.bridgeReports).toBe(false);
  expect(off.entries).toHaveLength(2);
});

test("a body names only the cards the board knows, each once", () => {
  const known = new Map<string, ReportLogCard["kind"]>([["9612c532", "pipeline"], ["fix-login-banner", "task"]]);
  expect(reportCardRefs("lane 9612c532 merged; 9612c532 again, task fix-login-banner done, deadbeef is a SHA", known)).toEqual([
    { id: "9612c532", kind: "pipeline" },
    { id: "fix-login-banner", kind: "task" },
  ]);
  expect(reportCardRefs("x9612c532 and fix-login-banner-2", known)).toEqual([]);

  sandbox();
  appendBridgeReports([report(1, { body: "Lane 9612c532 completed; PR #2146 is green." })]);
  const page = readProjectReportLog({ project: SCOPE.project }, { knownCards: () => known });
  expect(page.entries[0]!.cards).toEqual([{ id: "9612c532", kind: "pipeline" }]);
});

function seedAsks(project: string, count: number, from: number): void {
  const asks: OperatorAskRecord[] = Array.from({ length: count }, (_, index) => ({
    id: `ask:conv-${index}:claude:msg-${index}`,
    subject: `conv-${index}`,
    conversationId: `conv-${index}`,
    path: `/transcripts/${index}.jsonl`,
    project,
    role: "builder",
    title: null,
    messageId: `claude:msg-${index}`,
    /* Two lines share each second, so the cursor has ties to break. */
    messageAt: from + Math.floor(index / 2) * 1_000,
    gist: `question ${index}`,
    score: 0.9,
    recordedAt: new Date(from).toISOString(),
  }));
  mutateOperatorAsks((file) => { file.asks.push(...asks); }, new Date(from + 3_600_000));
}

test("stored «Asks you» rows never reach the log, and writing them moves no revision", () => {
  sandbox();
  appendBridgeReports([report(1), report(2)]);
  const before = readProjectReportLog({ project: SCOPE.project }, NO_CARDS);
  seedAsks(SCOPE.project, 3, Date.UTC(2026, 8, 24, 9, 0));
  const after = readProjectReportLog({ project: SCOPE.project }, NO_CARDS);
  expect(Object.keys(after)).not.toContain("asks");
  expect(after.entries.map((entry) => entry.seq)).toEqual(before.entries.map((entry) => entry.seq));
  expect(after.revision).toBe(before.revision);
  expect(readProjectReportLog({ project: SCOPE.project, since: before.revision }, NO_CARDS).unchanged).toBe(true);
});

test("the page carries the project's questions from the needs-you projection, and a resolution moves its revision", () => {
  sandbox();
  const now = new Date(Date.UTC(2026, 8, 24, 8, 30));
  const [open, resolved] = appendBridgeReports([
    report(1, { class: "question", body: "Keep 25 MB?" }),
    report(2, { class: "blocked", body: "Pick a base" }),
    report(3, { class: "status", body: "Two lanes running" }),
    report(4, { class: "question", body: "Another project's question", project: "repo-project-b", targetSeatConversationId: "conversation_seat_b" }),
  ]).appended;
  const questions = (inProject: (project: string) => boolean) => bridgeQuestionsForProject(inProject, { now });
  const before = readProjectReportLog({ project: SCOPE.project }, { ...NO_CARDS, questions });
  expect(before.questions).toEqual({ open: [open!.seq, resolved!.seq], resolved: [] });

  resolveBridgeAsks([resolved!.seq], { by: { kind: "operator", surface: "desktop" }, at: now.toISOString() });
  const after = readProjectReportLog({ project: SCOPE.project, since: before.revision }, { ...NO_CARDS, questions });
  expect(after.unchanged).toBeUndefined();
  expect(after.revision).not.toBe(before.revision);
  expect(after.questions).toEqual({ open: [open!.seq], resolved: [{ seq: resolved!.seq, at: now.toISOString() }] });
});

test("stored card references link title-only reports while older bodies keep their links", () => {
  sandbox(); readBridgeReportLog(); readBridgeChannel();
  appendBridgeReports([report(0, { body: "Finished the export", cards: ["task-a", "unknown-card"] }), report(1, { body: "task-b: legacy report" })]);
  const page = readProjectReportLog({ project: SCOPE.project }, { knownCards: () => new Map([["task-a", "task" as const], ["task-b", "task" as const]]) });
  expect(page.entries[0]!.cards).toEqual([{ id: "task-b", kind: "task" }]);
  expect(page.entries[1]!.cards).toEqual([{ id: "task-a", kind: "task" }]);
  expect(page.entries[1]!.body).toBe("Finished the export");
});

test("bridge replay retains the first ordinary side and its missing sibling", async () => {
  sandbox();
  const cache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = path.join(process.env.LLV_STATE_DIR!, "cache");
  try {
    const { preparePictureEvent } = await import("@/lib/reportMedia/event");
    const { sideOutcome } = await import("@/lib/reportMedia/mention");
    const { keptReportRow } = await import("@/lib/reportMedia/lookup");
    const dir = path.join(process.env.LLV_STATE_DIR!, "scratch", "bridge-side");
    fs.mkdirSync(dir, { recursive: true });
    const a = path.join(dir, "a.png"), b = path.join(dir, "b.png");
    const bytes = Buffer.from([137,80,78,71,13,10,26,10]);
    fs.writeFileSync(a, bytes);
    const body = a + " " + b;
    const materialMention = await preparePictureEvent(body, Number.MAX_SAFE_INTEGER, { project: SCOPE.project, conversation: null });
    const input = report(1, { body, materialMention });
    const event = appendBridgeReports([input]).appended[0]!.materialMention!;
    fs.writeFileSync(b, bytes);
    expect(appendBridgeReports([input]).skipped).toBe(1);
    expect(sideOutcome(event, 1)).toBe("unavailable-missing");
    expect(fs.readFileSync(keptReportRow(a, sideOutcome(event, 0))!.copy)).toEqual(bytes);
    const { pictureRaces } = await import("@/lib/reportMedia/pictureRace.fixture");
    await pictureRaces(path.join(dir, "race"), async text => {
      const prepared = await preparePictureEvent(text, Number.MAX_SAFE_INTEGER, { project: SCOPE.project, conversation: null });
      const second = report(2, { body: text, materialMention: prepared });
      expect(appendBridgeReports([second]).appended).toHaveLength(1);
      expect(appendBridgeReports([second]).skipped).toBe(1);
      return readProjectReportLog({ project: SCOPE.project }, NO_CARDS).entries.find(row => row.seq === 2)!.materialMention!;
    });
  } finally {
    if (cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = cache;
  }
});
