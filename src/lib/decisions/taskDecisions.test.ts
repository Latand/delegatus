import { expect, test } from "bun:test";
import fs from "node:fs";
import type { BoardTask } from "@/lib/tasks/types";
import type { Pipeline } from "@/lib/pipelines/types";
import { at, fixtureDecision, fixtureRound, putRow, scratchState } from "./decisions.fixture";
import { taskDecisions } from "./taskDecisions";

test("task decisions interleave revisions with stages and withhold unrelated and delivery fields", () => {
  const roots: string[] = [];
  const { db } = scratchState(roots);
  try {
    const round = (rev: number) => fixtureRound(1, {
      taskId: "task", source: { conversationId: "private", pipelineId: "lane", stageId: "build", attempt: 2 },
      decision: fixtureDecision(at(rev * 2), { kind: "member", memberId: "private" }, [
        { questionId: "place", options: [rev - 1] }, { questionId: "scope", options: [0, 1] },
      ], { revision: rev }),
    });
    const task = { id: "task", project: "project-a", prototypeReviews: [round(1)] } as BoardTask;
    const lane = { id: "lane", project: task.project, taskIds: ["task"], decisionAnswers: [
      { at: at(3), stageId: "check", attempt: 1, actor: { kind: "agent", conversationId: "private" },
        question: "Proceed?", answer: "Go ahead. Keep both.", clientRequestId: "private" },
    ] } as unknown as Pipeline;
    const read = () => taskDecisions(db, task, [task.project], [lane, { ...lane, project: "other" }, { ...lane, taskIds: [] }],
      new Set(["private"]), () => "Member");
    expect(read()).toHaveLength(3);
    putRow(db, "tasks", "t:task", task);
    task.prototypeReviews = [round(2)];
    putRow(db, "tasks", "t:task", task);
    const list = read();
    expect(list.map(row => row.choice)).toEqual(["Existing review", "Desktop, Phone", "Go ahead.", "New window", "Desktop, Phone"]);
    expect(list.slice(0, 2).map(row => [row.author, "memberName" in row])).toEqual([["member", false], ["member", false]]);
    expect(list[2]).toMatchObject({ author: "seat", stageId: "check", answer: "Go ahead. Keep both." });
    expect(list[3]).toMatchObject({ author: "member", memberName: "Member", stageId: "build", attempt: 2 });
    db.query("INSERT INTO operator_decision_revisions (revision_key, decision_id, source, answered_by, answered_via, outcome, choice_json, answered_at, recorded_at, adopted_by_member_id) SELECT 'adopted', id, 'adoption', 'member', 'viewer', 'skipped', '[]', ?1, ?1, 'past' FROM operator_decisions WHERE question_id = 'place'").run(at(5));
    const adopted = taskDecisions(db, task, [task.project], [], new Set(), id => id === "past" ? "Former member" : undefined);
    expect(adopted.at(-1)).toMatchObject({ author: "member", memberName: "Former member", outcome: "skipped" });
    expect(JSON.stringify(list)).not.toContain("private");
    expect(taskDecisions(db, { ...task, project: "other" }, ["other"], [], new Set(), () => undefined)).toEqual([]);
  } finally {
    db.close();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the task readers reject cross-origin requests and unknown ids, and read a stored form and an archived stage", async () => {
  const { NextRequest } = await import("next/server");
  const { GET: decisions } = await import("@/app/api/tasks/[id]/decisions/route");
  const { GET: picture } = await import("@/app/api/tasks/[id]/picture/route");
  const { saveTasks } = await import("@/lib/tasks/store");
  const { archiveSettledPipelines, buildPipeline, savePipelines } = await import("@/lib/pipelines/store");
  const round = fixtureRound(2, { taskId: "task", decision: fixtureDecision(at(4), { kind: "operator" }, [
    { questionId: "place", options: [1] }, { questionId: "scope", options: [0] },
  ]) });
  const task = { id: "task", project: "project-a", status: "inbox", placement: "unplaced", text: "Review layout", assignments: [],
    sources: [], createdAt: at(1), updatedAt: at(4), prototypeReviews: [round] } as BoardTask;
  saveTasks([task]);
  const { settlePicture } = await import("@/lib/done/taskPicture");
  const effectiveRole = { roleId: null, engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-write", promptScaffold: null } as const;
  const lane = buildPipeline({ id: "checks", task: "Checks", project: task.project, taskIds: [task.id], repoDir: "/repo",
    stages: [{ id: "build", kind: "run", prompt: "Check", next: null, effectiveRole }],
    srcPath: null, srcConversationId: null, now: at(1) });
  lane.state = "closed";
  lane.cursor = null;
  lane.closedAt = at(10);
  lane.decisionAnswers = [{ clientRequestId: "stage-answer", expectedRevision: "a".repeat(64), stageId: "build",
    attempt: 1, nextAttempt: 2, question: "Keep both?", answer: "Yes. Include them.", actor: { kind: "operator" }, at: at(6) }];
  const first = { effectiveRole, launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null,
    flowId: null, input: null, output: null, activatedBy: null, error: null };
  lane.runs[0]!.attempts.push(
    { ...first, n: 1, state: "needs_decision", startedAt: at(1), completedAt: at(5), verdict: { status: "needs_decision" } },
    { ...first, n: 2, state: "passed", startedAt: at(7), completedAt: at(8), verdict: { status: "pass", frames: [
      { path: "screens/board.png", width: 390, theme: "dark", lang: "uk", sha256: "a".repeat(64) },
    ] } },
  );
  settlePicture(lane);
  savePipelines([lane]);
  expect(await archiveSettledPipelines(Date.parse(at(60 * 24 * 50)))).toBe(1);
  for (const [key, get] of [["decisions", decisions], ["picture", picture], ["picture?stages=1", picture]] as const) {
    const read = (id: string, origin = "http://localhost") => get(new NextRequest(`http://localhost/api/tasks/${id}/${key}`,
      { headers: { host: "localhost", origin } }), { params: Promise.resolve({ id }) });
    expect((await read(task.id, "https://other.invalid")).status).toBe(403);
    expect((await read("missing")).status).toBe(404);
    const response = await read(task.id);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    if (key === "decisions") expect(body.decisions.map((row: { choice: string }) => row.choice)).toEqual(["New window", "Desktop", "Yes."]);
    else if (key === "picture?stages=1") {
      expect(body.frames).toEqual([{ pipelineId: "checks", stageId: "build", attempt: 2, src: expect.any(String) }]);
      const media = new URL(body.frames[0].src, "http://localhost");
      expect(media.searchParams.get("taskId")).toBe(task.id);
      expect(media.searchParams.get("path")).toEndWith("checks/screens/board.png");
    } else {
      expect(body.picture).toMatchObject({ pipelineId: "checks", stageId: "build", attempt: 2, frame: { path: "screens/board.png" } });
      const media = new URL(body.picture.src, "http://localhost");
      expect(media.searchParams.get("taskId")).toBe(task.id);
      expect(media.searchParams.get("path")).toEndWith("checks/screens/board.png");
    }
  }
});
