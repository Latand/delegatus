import { expect, test } from "bun:test";

import { translate, type Locale } from "@/lib/i18n/core";
import type { Pipeline, PipelineStage, PipelineStageAttempt, PipelineStageReport, StageVerdict } from "@/lib/pipelines/types";
import { projectAccountRefusalDetail } from "@/lib/accounts/projectBindings";
import { publicProvisioningPipeline } from "@/lib/pipelines/provisioningRecord";
import { recordProjectRemote } from "@/lib/projects/aliases";
import { buildPipeline } from "@/lib/pipelines/store";
import type { FileEntry } from "@/lib/types";

import { attentionReason } from "../attention";
import { taskChronology } from "../kanban/taskChronologyModel";
import { conversationOperatorAsk, laneOperatorAsk } from "./operatorAsk";

/*
 * docs/design/attention-auto-resolve.md, acceptance 5: every row the operator
 * still gets says in one plain sentence what to choose or do and what happens
 * next, in English and Ukrainian, and a lane's decision shows the stage's own
 * question and options. The 11:18Z panel showed a lane as «потрібне рішення ·
 * diagnose» and nothing else; that row now carries its question.
 */

const now = Date.parse("2026-10-11T12:00:00Z") / 1000;
const at = new Date((now - 600) * 1000).toISOString();
const t = (locale: Locale) => (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate(locale, key, params);

const file = (extra: Partial<FileEntry>): FileEntry => ({
  root: "claude-projects", name: "agent", path: "/t/agent.jsonl", project: "project-a", title: "agent", kind: "session", engine: "claude", fmt: "claude",
  parent: null, mtime: now - 600, size: 1, activity: "idle", proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null, ...extra,
}) as FileEntry;

const role: PipelineStage["effectiveRole"] = { roleId: "reviewer", engine: "codex", model: null, effort: null,
  access: "read-only", promptScaffold: null };
const stage = (id: string, next: string | null = null, onFail: PipelineStage["onFail"] = null): PipelineStage => ({
  id, kind: "run", prompt: "Review the change", next, onFail, effectiveRole: role,
});
const verdictReport = (verdict: StageVerdict, summary: string | null): PipelineStageReport => ({
  seq: 1, at, actor: { kind: "operator" }, verdict, summary, calls: 1,
  provenance: { head: null, branch: "", uncommitted: null, pullRequest: null, outputs: [] },
});
const attempt = (stageRole: PipelineStage["effectiveRole"], state: PipelineStageAttempt["state"], verdict: StageVerdict | null,
  report: PipelineStageReport | null = null, activatedBy: PipelineStageAttempt["activatedBy"] = null): PipelineStageAttempt => ({
  n: 1, state, effectiveRole: stageRole, launchId: null, conversationId: null, sessionId: null, agentPath: null,
  paneId: null, flowId: null, startedAt: at, completedAt: at, input: null, activatedBy, output: null, verdict, report, error: null,
});

const diagnose = (report: PipelineStageReport | null, extra: Partial<Pipeline> = {}): Pipeline => {
  const stages = extra.stages ?? [stage("diagnose")];
  const pipeline = buildPipeline({ id: "lane", task: "Fix the panel", project: "project-a", repoDir: "/repo",
    stages, srcPath: null, srcConversationId: null, now: at });
  pipeline.state = "needs_decision";
  pipeline.stateDetail = "stage verdict: needs_decision";
  if (extra.runs) pipeline.runs = extra.runs;
  else if (report) pipeline.runs[0]!.attempts.push(attempt(stages[0]!.effectiveRole, "needs_decision", report.verdict, report));
  Object.assign(pipeline, extra);
  return pipeline;
};

const verdict: StageVerdict = { status: "needs_decision" };

for (const locale of ["en", "uk"] as const) {
  const tr = t(locale);

  test(`${locale}: a reported summary is the question when the stage named no options`, () => {
    const report = verdictReport(verdict, "Should the panel keep showing cleared rows?");
    const ask = laneOperatorAsk(tr, diagnose(report));
    expect(ask).toMatchObject({ question: "Should the panel keep showing cleared rows?", options: [] });
    expect(ask.sentence.length).toBeGreaterThan(40);
  });

  test.each(["needs_decision", "fail"] as const)(`${locale}: a legacy terminal re-check with %s findings directs the operator to accept the retained head`, status => {
    const head = "a".repeat(40);
    const finding = `P2 — Retained ${status} finding`;
    const reviewStage = stage("review", null, { to: "fix", maxRounds: 1, onExhausted: "advance" });
    const fixStage = stage("fix", "review");
    const reviewVerdict: StageVerdict = { status, findings: [finding] };
    const lane = diagnose(verdictReport(reviewVerdict, "Review result."), {
      lastPassedCommit: head,
      stages: [reviewStage, fixStage],
      cursor: { stageId: "review", state: "pending", input: null, activatedBy: null },
      runs: [
        { stageId: "review", attempts: [{ ...attempt(role, status === "fail" ? "failed" : "needs_decision", reviewVerdict,
          verdictReport(reviewVerdict, "Review result."), { stageId: "fix", attempt: 1, edge: "pass", budgetRecheck: true }), n: 2 }] },
        { stageId: "fix", attempts: [{ ...attempt(role, "passed", { status: "pass" }, null,
          { stageId: "review", attempt: 1, edge: "fail", budgetSpent: true }) }] },
      ],
    });
    const ask = laneOperatorAsk(tr, lane);
    expect(ask).toMatchObject({ question: null, options: [] });
    expect(ask.sentence).toContain(locale === "en"
      ? "use pipeline_action accept-head to deliver the retained head"
      : "виконайте pipeline_action accept-head, щоб передати збережену версію");
    expect(ask.sentence).toContain(locale === "en" ? "findings" : "зауваження");
    expect(ask.sentence).toContain(locale === "en"
      ? "With automatic merging enabled for this project, required checks gate the merge; otherwise the delivered lane remains ready for the operator."
      : "Якщо для проєкту ввімкнено автоматичне злиття, його визначають обов’язкові перевірки; інакше переданий процес залишиться готовим для оператора.");
    if (locale === "uk") expect(ask.sentence).not.toContain("stage failed its legacy terminal re-check");
  });

  test(`${locale}: a parked question remains in the language supplied by its author`, () => {
    const question = "Чи залишити очищені рядки на панелі?";
    expect(laneOperatorAsk(tr, diagnose(verdictReport(verdict, question))).question).toBe(question);
  });

  test(`${locale}: a mechanical stop says what stopped it, and an unstated decision says where to read it`, () => {
    const stopped = laneOperatorAsk(tr, diagnose(null, { stateDetail: "stage host died without output twice; automatic relaunch exhausted" }));
    expect(stopped.question).toBeNull();
    expect(stopped.sentence).toContain("stage host died without output twice");
    const unstated = laneOperatorAsk(tr, diagnose(null));
    expect(unstated.sentence).not.toContain("stage verdict");
  });

  test(`${locale}: every conversation reason has its own sentence, none of them a bare label`, () => {
    const reasons = [
      file({ pendingQuestion: { kind: "question", toolUseId: "q", askedAt: at, questions: [{ question: "Which database?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "", recommended: true }, { label: "SQLite", description: "", recommended: false }] }] } as FileEntry["pendingQuestion"] }),
      file({ pendingQuestion: { kind: "plan", toolUseId: "p", askedAt: at } as FileEntry["pendingQuestion"] }),
      file({ pendingPermission: { id: "perm", since: at, tool: "Bash", command: "make deploy" } as FileEntry["pendingPermission"] }),
      file({ stuckDelivery: { state: "delivery-uncertain", since: at } as FileEntry["stuckDelivery"] }),
      file({ path: "spawn:launch", spawn: { state: "failed", admittedAt: (now - 600) * 1000, error: "account signed out" } as FileEntry["spawn"] }),
      file({ memoryKill: { at, limit: "agent", limitBytes: 4 * 2 ** 30, fatal: true } as FileEntry["memoryKill"] }),
      file({ operatorAsk: { id: "ask", messageAt: (now - 600) * 1000, gist: "Merge it now?", state: "open" } as FileEntry["operatorAsk"] }),
      file({ bridgeAsks: [{ id: "report", at, seq: 3, body: "Pick a release day" }] as FileEntry["bridgeAsks"] }),
    ];
    const sentences = reasons.map((entry) => {
      const reason = attentionReason(entry, now)!;
      return conversationOperatorAsk(tr, reason, entry);
    });
    expect(sentences[0]).toMatchObject({ question: "Which database?", options: ["Postgres", "SQLite"], recommended: 0 });
    expect(sentences[2]!.sentence).toContain("make deploy");
    expect(sentences[4]!.sentence).toContain("account signed out");
    expect(sentences[6]!.sentence).toContain("Merge it now?");
    for (const ask of sentences) {
      expect(ask.sentence).toMatch(/[;:]/);
      expect(ask.sentence.length).toBeGreaterThan(50);
    }
    expect(new Set(sentences.map((ask) => ask.sentence)).size).toBe(sentences.length);
  });
}

test("Needs you and the chronology name the project of a new and of a stored account refusal", () => {
  const project = `repo-${"1".repeat(32)}`;
  recordProjectRemote({ project, canonicalRemote: "github.com/example/lantern-shop" });
  const fresh = projectAccountRefusalDetail({ kind: "exhausted", resetsAt: null, allowedAccountIds: ["main"] }, "codex", project);
  const stored = `no allowed codex account has capacity for project ${project} (allowed codex accounts: main); resetsAt=unknown`;
  for (const refusal of [fresh, stored]) {
    const parked = diagnose(null, { project, stateDetail: refusal, cursor: { stageId: "diagnose", state: "pending" } as Pipeline["cursor"] });
    parked.runs[0]!.attempts.push({ ...attempt(role, "needs_decision", null), error: refusal });
    // What every browser read and the seat's own read of Needs you receive.
    const lane = publicProvisioningPipeline(parked);
    expect(parked.stateDetail).toBe(refusal);
    const ask = laneOperatorAsk(t("uk"), lane).sentence;
    const detail = taskChronology({ taskCreatedAt: at, pipelines: [lane], past: [], cleared: [], seatConversationIds: [] }).find((entry) => entry.stop)?.detail;
    for (const text of [ask, detail]) {
      expect(text).toContain("for project lantern-shop (repo-11111111) (");
      expect(text).not.toContain(project);
    }
  }
  const quiet = diagnose(null, { project });
  expect(publicProvisioningPipeline(quiet)).toBe(quiet);
});
