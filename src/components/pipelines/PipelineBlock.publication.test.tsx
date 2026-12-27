import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { summarizePipeline } from "@/components/kanban/pipelineSummary";
import { translate } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import { PipelineBlock, PipelineStateLine } from "./PipelineBlock";

const nowMs = Date.parse("2026-09-25T10:00:00Z");
const closedAt = new Date(nowMs - 60_000).toISOString();

test("the card, task row and lane screen wait for the accepted commit to be published", () => {
  const pipeline: Pipeline = {
    id: "local", task: "Update search", taskIds: ["search"], project: "fixture",
    state: "completed", createdAt: closedAt, closedAt, cursor: null, stages: [], runs: [],
    baseRef: "b".repeat(40), lastPassedCommit: "a".repeat(40), publication: "internal",
    repoDir: "", worktreeDir: "", branch: "topic", baseBranch: "main", pausedState: null,
    srcPath: null, srcConversationId: null, stateDetail: null,
  };
  for (const published of [false, true]) {
    pipeline.publishedCommit = published ? pipeline.lastPassedCommit : null;
    const summary = summarizePipeline(pipeline);
    const word = translate("en", published ? "pipelineState.completed" : "taskHistory.unpublished");
    for (const row of [
      <PipelineBlock key="card" summary={summary} density="card" nowMs={nowMs} />,
      <PipelineBlock key="task" summary={summary} density="task" nowMs={nowMs} />,
      <PipelineStateLine key="screen" summary={summary} nowMs={nowMs} />,
    ]) {
      expect(renderToStaticMarkup(row)).toContain(word);
    }
  }
});
