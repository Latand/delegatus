import fs from "node:fs";

import { readSelf } from "@/lib/links/self";
import { findPipelineRecord, withPipelineProjectAdmission } from "@/lib/pipelines/store";
import { canonicalProject } from "@/lib/projects/aliases";
import { loadTasksByIds } from "@/lib/tasks/store";
import { instanceWorkQueueFile, WorkQueueStore } from "./store";

const cancellationCursor = { cancelledAfter: 0 };
let targetCursor = 0;
let maintaining = false;

export async function maintainExistingWorkQueue(now: number, ownsTraffic: () => boolean) {
  const filename = instanceWorkQueueFile();
  if (maintaining || !ownsTraffic() || !fs.existsSync(filename)) return;
  maintaining = true;
  try {
    const store = new WorkQueueStore(filename);
    try { store.maintain(now, 50, cancellationCursor); }
    finally { store.close(); }
    const install = readSelf()?.installId;
    if (!install) return;
    await withPipelineProjectAdmission(() => {
      if (!ownsTraffic()) return;
      const store = new WorkQueueStore(filename);
      try {
        targetCursor = store.reconcileTargets(install, targetCursor, now, entries => {
          const taskIds = new Set(entries.flatMap(entry => entry.taskIds));
          const done = new Set(loadTasksByIds(taskIds).filter(task => task.status === "done").map(task => task.id));
          const pipelines = new Map([...new Set(entries.flatMap(entry => entry.pipelineId ? [entry.pipelineId] : []))]
            .map(id => [id, findPipelineRecord(id)]));
          const reasons = new Map<string, { code: "lane-closed" | "task-done"; text: string }>();
          for (const entry of entries) {
            const pipeline = entry.pipelineId ? pipelines.get(entry.pipelineId) : null;
            if (entry.pipelineId && (!pipeline || pipeline.state === "closed" || pipeline.closedAt || pipeline.activationCloseRequested
              || canonicalProject(pipeline.project) !== canonicalProject(entry.project)
              || !pipeline.stages.some(stage => stage.id === entry.stageId))) {
              reasons.set(entry.id, { code: "lane-closed", text: "The lane no longer offers the queued stage in this project." });
            } else if (entry.taskIds.some(id => done.has(id))) {
              reasons.set(entry.id, { code: "task-done", text: "A task attached to the request is done." });
            }
          }
          return reasons;
        });
      } finally { store.close(); }
    });
  } finally { maintaining = false; }
}
