import { translate } from "@/lib/i18n/core";
import { decisionLine, reasonLine } from "./decision";
import { needsYouRowText } from "./needsYouPanel";
import { conversationOperatorAsk } from "./operatorAsk";
import { expect, test } from "bun:test";

import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

import { buildProjectSummaries, railProjectOrder } from "../projectModel";
import { buildNeedsYouQueue, needsYouHolds } from "./attentionQueue";
import { needsYouCounts, needsYouEntryRole, needsYouEntrySince, needsYouSections, needsYouSubject } from "./needsYouPanel";

/*
 * The needs-you panel's pure half (docs/design/needs-you-options.md, option
 * B): the one queue by project, the role behind each row, what «Dismiss»
 * names, and the per-project count the rail reads.
 */

const NOW = 1_800_000_000;
const iso = (secondsAgo: number) => new Date((NOW - secondsAgo) * 1000).toISOString();

function file(path: string, project: string, over: Partial<FileEntry> = {}): FileEntry {
  return {
    root: "claude-projects", name: path, path, project, title: path, engine: "claude", kind: "session", fmt: "claude",
    parent: null, mtime: NOW - 60, size: 10, activity: "idle", proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null,
    conversationId: `conversation_${path.slice(1)}`,
    ...over,
  } as FileEntry;
}

function lane(id: string, project: string, over: Partial<Pipeline> = {}): Pipeline {
  return {
    id, task: `Lane ${id}`, taskIds: [], project, repoDir: "/repo", worktreeDir: "/repo-lane", branch: `lane/${id}`, baseBranch: "main", baseRef: "main",
    lastPassedCommit: "",
    stages: [
      { id: "implement", kind: "run", effectiveRole: { roleId: "builder" } },
      { id: "verify", kind: "run", effectiveRole: { roleId: "verifier" } },
    ],
    runs: [{ stageId: "verify", attempts: [{ n: 1, state: "failed", verdict: { status: "fail", findings: ["one"] }, completedAt: iso(900) }] }],
    cursor: { stageId: "verify", state: "needs_decision", input: null, activatedBy: null },
    state: "needs_decision", pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null, createdAt: iso(7_200), closedAt: null,
    ...over,
  } as unknown as Pipeline;
}

const waiting = (since: number) => ({ waitingInput: { since: NOW - since, screenTail: "❯ 1. Yes", target: "llv:0.0", menu: null } }) as Partial<FileEntry>;

/* Three projects, the oldest wait in «gamma». alpha's seat has two open
   questions in the report log. */
const FILES = [
  file("/gamma-old", "gamma", waiting(3_000)),
  file("/alpha-builder", "alpha", { ...waiting(2_000), durableLineage: { kind: "spawn", role: "builder", parentConversationId: null, reviewsConversationId: null, memberships: [] } } as unknown as Partial<FileEntry>),
  file("/beta", "beta", waiting(1_000)),
  file("/alpha-seat", "alpha", {
    bridgeAsks: [
      { id: "ask-1", at: iso(500), seq: 21, body: "Keep 25 MB?" },
      { id: "ask-2", at: iso(400), seq: 22, body: "Weekends too?" },
    ],
    bridgeAsk: { id: "ask-2", at: iso(400), seq: 22, body: "Weekends too?" },
  }),
];
const PIPELINES = [lane("lane-alpha", "alpha"), lane("lane-beta-dismissed", "beta", { dismissedAt: iso(10), dismissedBy: { kind: "operator" } } as Partial<Pipeline>)];
const QUEUE = buildNeedsYouQueue(FILES, PIPELINES, NOW, []);

test("an orchestrator seat with several open questions is several rows, each carrying its report", () => {
  const asks = QUEUE.filter((entry) => entry.kind === "conversation" && entry.item.reason.report);
  expect(asks.map((entry) => entry.id)).toEqual(["ask-1", "ask-2"]);
  expect(asks.map((entry) => entry.kind === "conversation" ? entry.item.reason.report : null)).toEqual([{ seq: 21, body: "Keep 25 MB?" }, { seq: 22, body: "Weekends too?" }]);
});

test("the queue is grouped by project: the project on screen first, rows oldest wait first with lanes among the conversations", () => {
  const sections = needsYouSections(QUEUE, "alpha");
  expect(sections.map((section) => [section.project, section.entries.map((entry) => entry.id)])).toEqual([
    /* The lane parked 900 s ago sits between the 2 000 s wait and the questions of 500 s and 400 s. */
    ["alpha", ["/alpha-builder:waiting:" + (NOW - 2_000), "lane-alpha", "ask-1", "ask-2"]],
    ["gamma", ["/gamma-old:waiting:" + (NOW - 3_000)]],
    ["beta", ["/beta:waiting:" + (NOW - 1_000)]],
  ]);
  for (const section of sections) {
    const since = section.entries.map((entry) => needsYouEntrySince(entry)!);
    expect(since).toEqual([...since].sort((a, b) => a - b));
  }
  /* On the Overview no project leads. */
  expect(needsYouSections(QUEUE, null).map((section) => section.project)).toEqual(["gamma", "alpha", "beta"]);
  /* A project with nothing waiting has no section, even on screen. */
  expect(needsYouSections(QUEUE, "delta").map((section) => section.project)).toEqual(["gamma", "alpha", "beta"]);
});

test("the sections after the project on screen follow the rail's order, crowned projects first", () => {
  /* The rail as it lists these projects: beta crowned, then the rest by its own rule. */
  const summaries = buildProjectSummaries(FILES, NOW, [], [], PIPELINES, {}, needsYouCounts(QUEUE));
  const rail = railProjectOrder(summaries, new Set(["beta"]), new Set());
  expect(rail[0]).toBe("beta");
  const overview = needsYouSections(QUEUE, null, rail).map((section) => section.project);
  expect(overview).toEqual(rail.filter((project) => overview.includes(project)));
  /* The queue's own order would have put gamma, the oldest wait, first. */
  expect(overview).not.toEqual(needsYouSections(QUEUE, null).map((section) => section.project));
  /* On a project, it leads and the others keep the rail's order. */
  const onGamma = needsYouSections(QUEUE, "gamma", rail).map((section) => section.project);
  expect(onGamma).toEqual(["gamma", ...rail.filter((project) => project !== "gamma" && overview.includes(project))]);
  /* A project the rail does not list follows the ones it does. */
  expect(needsYouSections(QUEUE, null, ["beta"]).map((section) => section.project)).toEqual(["beta", "gamma", "alpha"]);
});

test("each row's role: the spawn role, the orchestrator for a question in the report log, the stage a lane stopped on", () => {
  const roles = Object.fromEntries(QUEUE.map((entry) => [entry.id, needsYouEntryRole(entry, PIPELINES)]));
  expect(roles[`/alpha-builder:waiting:${NOW - 2_000}`]).toBe("builder");
  expect(roles["ask-1"]).toBe("orchestrator");
  expect(roles["lane-alpha"]).toBe("verifier");
  expect(roles[`/beta:waiting:${NOW - 1_000}`]).toBe("neutral");
});

test("a question from Legatus's own seat wears Legatus, and a project seat's keeps the orchestrator", () => {
  const legatusSeat = file("/legatus-seat", "legatus:install-a", {
    bridgeAsks: [{ id: "ask-legatus", at: iso(300), seq: 3, body: "Hold the deploy?" }],
    bridgeAsk: { id: "ask-legatus", at: iso(300), seq: 3, body: "Hold the deploy?" },
  } as Partial<FileEntry>);
  const queue = buildNeedsYouQueue([...FILES, legatusSeat], PIPELINES, NOW, []);
  const roleOf = (id: string) => needsYouEntryRole(queue.find((entry) => entry.id === id)!, PIPELINES);
  expect(roleOf("ask-legatus")).toBe("legatus");
  expect(roleOf("ask-1")).toBe("orchestrator");
  /* An update a seat wrote: its project names the seat. */
  const update = (project: string) => ({ kind: "update", id: `auto-update:${project}`, decision: { project } }) as unknown as Parameters<typeof needsYouEntryRole>[0];
  expect(needsYouEntryRole(update("legatus:install-a"), PIPELINES)).toBe("legatus");
  expect(needsYouEntryRole(update("alpha"), PIPELINES)).toBe("orchestrator");
});

for (const locale of ["en", "uk"] as const) {
  test(`the words of Legatus's wait name Legatus on the row and the toast, a project seat's name its orchestrator (${locale})`, () => {
    const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate(locale, key, params);
    const asks = { bridgeAsks: [{ id: "ask-legatus", at: iso(300), seq: 3, body: "Hold the deploy?" }], bridgeAsk: { id: "ask-legatus", at: iso(300), seq: 3, body: "Hold the deploy?" } };
    const seated = { durableLineage: { kind: "spawn", role: "orchestrator", parentConversationId: null, reviewsConversationId: null, memberships: [] } };
    const legatus = file("/legatus-seat", "legatus:install-a", { ...asks, ...seated } as unknown as Partial<FileEntry>);
    const queue = buildNeedsYouQueue([...FILES, legatus], PIPELINES, NOW, []);
    const row = (id: string) => needsYouRowText(t, queue.find((entry) => entry.id === id)!);
    expect(row("ask-legatus").line).toBe(translate(locale, "legatus.form.needs.ask.decision"));
    expect(row("ask-1").line).toBe(translate(locale, "needs.ask.decision"));
    const toast = decisionLine(t, legatus, NOW)!;
    expect(toast).toBe(`${translate(locale, "legatus.form.status.awaitingDecision")} · ${translate(locale, "legatus.title")}`);
    const project = decisionLine(t, file("/atlas-seat", "atlas", { ...asks, ...seated } as unknown as Partial<FileEntry>), NOW)!;
    expect(project).toBe(`${translate(locale, "status.awaitingDecision")} · ${translate(locale, "roleCopy.orchestrator.name")}`);
  });
}

test("«Dismiss» names exactly what the row drew: a report by seq, a conversation by its reason, a lane by its movement", () => {
  const byId = new Map(QUEUE.map((entry) => [entry.id, entry] as const));
  expect(needsYouSubject(byId.get("ask-2")!)).toEqual({ kind: "report", seq: 22 });
  expect(needsYouSubject(byId.get(`/beta:waiting:${NOW - 1_000}`)!)).toEqual({
    kind: "conversation", conversationId: "conversation_beta", path: "/beta", reasonId: `/beta:waiting:${NOW - 1_000}`, reason: "permission",
  });
  expect(needsYouSubject(byId.get("lane-alpha")!)).toMatchObject({ kind: "pipeline", pipelineId: "lane-alpha" });
});

test("the rail's ⏸ reads the panel's grouping: one number per project, a dismissed lane counted nowhere", () => {
  const counts = needsYouCounts(QUEUE);
  expect(Object.fromEntries(counts)).toEqual({ gamma: 1, alpha: 4, beta: 1 });
  const summaries = Object.fromEntries(buildProjectSummaries(FILES, NOW, [], [], PIPELINES, {}, counts).map((summary) => [summary.project, summary.attentionCount]));
  expect(summaries).toEqual({ gamma: 1, alpha: 4, beta: 1 });
  /* Without the grouping the rail counted the dismissed lane and one row for
     a seat with two questions. */
  const legacy = Object.fromEntries(buildProjectSummaries(FILES, NOW, [], [], PIPELINES, {}).map((summary) => [summary.project, summary.attentionCount]));
  expect(legacy).not.toEqual(summaries);
});

test("over «Needs you» the rail's ⏸ counts the forms alone: a stopped lane, a worker's question, the operator's own prompts and the seat's report questions count nowhere", () => {
  /* The operator answers forms (2026-12-04): the three screen prompts sit in
     the operator's own sessions, the builder was launched by the operator (no
     delegation), alpha's seat asks in its report log, and a worker a lane
     started in beta, with no seat routing it, stays on its card. */
  const worker = file("/beta-stage", "beta", { ...waiting(800), durableLineage: { kind: "spawn", role: "builder", depth: 1, parentConversationId: null, reviewsConversationId: null, memberships: [] } } as unknown as Partial<FileEntry>);
  const whole = buildNeedsYouQueue([...FILES, worker], PIPELINES, NOW, []);
  expect(whole.length).toBeGreaterThan(0);
  const counts = needsYouCounts(whole.filter(needsYouHolds));
  expect(Object.fromEntries(counts)).toEqual({});
  const summaries = Object.fromEntries(buildProjectSummaries([...FILES, worker], NOW, [], [], PIPELINES, {}, counts).map((summary) => [summary.project, summary.attentionCount]));
  expect(summaries).toEqual({ gamma: 0, alpha: 0, beta: 0 });
});

test("an agent that asked the operator in prose («Asks you») is a row of its project: its spawn role, its reason, counted once", () => {
  const ask = file("/delta-architect", "delta", {
    durableLineage: { kind: "spawn", role: "architect", parentConversationId: null, reviewsConversationId: null, memberships: [] },
    operatorAsk: { id: "ask:conversation_delta-architect:claude:msg-1", messageAt: (NOW - 700) * 1000, gist: "Keep the presets, or fold them into one Export button?" },
  } as unknown as Partial<FileEntry>);
  const queue = buildNeedsYouQueue([...FILES, ask], PIPELINES, NOW, []);
  const entry = queue.find((candidate) => candidate.id === "ask:conversation_delta-architect:claude:msg-1")!;
  expect(entry.kind).toBe("conversation");
  expect(entry.kind === "conversation" ? entry.item.reason.kind : null).toBe("ask");
  expect(needsYouEntryRole(entry, PIPELINES)).toBe("architect");
  expect(needsYouSections(queue, "delta")[0]).toEqual({ project: "delta", entries: [entry] });
  expect(needsYouSubject(entry)).toEqual({
    kind: "conversation", conversationId: "conversation_delta-architect", path: "/delta-architect", reasonId: "ask:conversation_delta-architect:claude:msg-1", reason: "ask",
  });
  expect(needsYouCounts(queue).get("delta")).toBe(1);
});


test("the read and desktop row share their title and localized line in both languages", () => {
  for (const locale of ["en", "uk"] as const) {
    const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate(locale, key, params);
    for (const entry of QUEUE) {
      const text = needsYouRowText(t, entry);
      if (entry.kind === "conversation") {
        expect(text.title).toBe(entry.item.reason.report?.body ?? entry.item.file.title);
        /* The card's short label stays; the row's line is the sentence on
           what to do (docs/design/attention-auto-resolve.md). */
        expect(text.label).toBe(reasonLine(t, entry.item.reason));
        expect(text.line).toBe(conversationOperatorAsk(t, entry.item.reason, entry.item.file).sentence);
      }
    }
    expect(needsYouRowText(t, { kind: "prototype", id: "prototype:r", notice: { title: "Layout" } as never })).toEqual({
      title: "Layout", line: t("needs.ask.prototype"), label: t("proto.notice.open"), question: null, options: [], recommended: null,
    });
    /* A round waiting for answers states what is being decided. */
    expect(needsYouRowText(t, { kind: "prototype", id: "prototype:r", notice: { title: "Pay in instalments", roundTitle: "Which provider?", asks: "questions" } as never })).toMatchObject({
      title: "Pay in instalments", question: "Which provider?", line: t("needs.ask.prototypeQuestions"),
    });
    expect(needsYouRowText(t, { kind: "prototype", id: "prototype:r", notice: { title: "Layout", roundTitle: "Variants" } as never }).question).toBeNull();
  }
});
