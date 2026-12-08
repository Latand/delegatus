import { expect, test } from "bun:test";

import { translate, type Locale } from "@/lib/i18n/core";
import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

import { attentionReason } from "../attention";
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

const diagnose = (report: object | null, extra: Partial<Pipeline> = {}): Pipeline => ({
  id: "lane", task: "Fix the panel", project: "project-a", state: "needs_decision", createdAt: at, stateDetail: "stage verdict: needs_decision",
  stages: [{ id: "diagnose", kind: "run", role: { roleId: "researcher" } }], cursor: { stageId: "diagnose" },
  runs: [{ stageId: "diagnose", attempts: [{ n: 1, state: "needs_decision", report }] }], ...extra,
}) as unknown as Pipeline;

const verdict = { status: "needs_decision" };

for (const locale of ["en", "uk"] as const) {
  const tr = t(locale);

  test(`${locale}: a reported summary is the question when the stage named no options`, () => {
    const ask = laneOperatorAsk(tr, diagnose({ verdict, summary: "Should the panel keep showing cleared rows?" }));
    expect(ask).toMatchObject({ question: "Should the panel keep showing cleared rows?", options: [] });
    expect(ask.sentence.length).toBeGreaterThan(40);
  });

  test.each(["needs_decision", "fail"] as const)(`${locale}: a legacy terminal re-check with %s findings directs the operator to accept the retained head`, status => {
    const head = "a".repeat(40);
    const lane = diagnose({ verdict: { status, findings: ["P2 — Retained finding"] }, summary: "Review result." }, {
      lastPassedCommit: head,
      stages: [
        { id: "review", next: null, onFail: { to: "fix", maxRounds: 1 } },
        { id: "fix", next: "review" },
      ],
      cursor: { stageId: "review" },
      runs: [
        { stageId: "review", attempts: [{ n: 2, state: status === "fail" ? "failed" : "needs_decision", completedAt: at,
          verdict: { status, findings: ["P2 — Retained finding"] }, report: { verdict: { status }, summary: "Review result." },
          activatedBy: { stageId: "fix", attempt: 1, edge: "pass", budgetRecheck: true } }] },
        { stageId: "fix", attempts: [{ n: 1, state: "passed", completedAt: at,
          activatedBy: { stageId: "review", attempt: 1, edge: "fail", budgetSpent: true } }] },
      ],
    });
    const ask = laneOperatorAsk(tr, lane);
    expect(ask).toMatchObject({ question: null, options: [] });
    expect(ask.sentence).toContain("accept-head");
    expect(ask.sentence).toContain(locale === "en" ? "required checks" : "обов’язкових перевірок");
    expect(ask.sentence).toContain(locale === "en" ? "findings" : "зауваження");
    expect(ask.sentence).toContain(locale === "en" ? "With automatic merging enabled" : "Якщо для проєкту ввімкнено автоматичне злиття");
    if (locale === "uk") expect(ask.sentence).not.toContain("stage failed its legacy terminal re-check");
  });

  test(`${locale}: a parked question remains in the language supplied by its author`, () => {
    const question = "Чи залишити очищені рядки на панелі?";
    expect(laneOperatorAsk(tr, diagnose({ verdict, summary: question })).question).toBe(question);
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
