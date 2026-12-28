import { expect, test } from "bun:test";
import { laneSummary } from "@/lib/boardSummary";
import type { Pipeline } from "@/lib/pipelines/types";
import { finishedPicture, settlePicture, taskPicture } from "./taskPicture";
import type { DoneItemV1 } from "./types";

const at = (n: number) => new Date(n * 60_000).toISOString();
function lane(id: string, n: number): Pipeline {
  const frame = { path: "first.png", width: 390, theme: "dark", lang: "uk", sha256: "a".repeat(64) };
  return { id, taskIds: ["task"], project: "fixture", state: "running", stages: [{ id: "build", kind: "run", next: null }], runs: [
    { stageId: "build", attempts: [{ n: 1, state: "passed", completedAt: at(n),
      verdict: { status: "pass", frames: [frame, { ...frame, path: "second.png" }] } }] },
  ] } as unknown as Pipeline;
}
test("a fail edge removes the frame even before the repair starts, across summary reads", () => {
  const one = lane("first", 1), two = lane("second", 2);
  settlePicture(two);
  expect(two.picture?.frame.path).toBe("first.png");
  const read = () => taskPicture([laneSummary(one), laneSummary(two)])?.pipelineId;
  expect(read()).toBe("second");
  two.runs.push({ stageId: "review", attempts: [{ n: 1, state: "failed", completedAt: at(3) } as never] });
  const activatedBy = { edge: "fail" as const, stageId: "review", attempt: 1 };
  two.cursor = { state: "pending", stageId: "repair", input: null, activatedBy };
  settlePicture(two);
  expect(two.picture).toBeUndefined();
  expect(read()).toBe("first");
  two.cursor = null;
  two.runs.push({ stageId: "repair", attempts: [{ n: 1, state: "running", activatedBy } as never] });
  expect(read()).toBe("first");
  two.runs[2]!.attempts[0] = { ...two.runs[0]!.attempts[0]!, activatedBy, completedAt: at(4) };
  expect(read()).toBe("second");
  two.runs[2]!.attempts[0]!.historical = true;
  expect(taskPicture([laneSummary(two)])?.stageId).toBe("build");
  expect(taskPicture([])).toBeNull();
});
test("the finished fallback belongs to the task, project and finished lane", () => {
  const done = lane("lane", 1);
  const item = { frame: { src: "/api/image?done=lane", caption: "" }, at: at(2), project: done.project,
    refs: { pipelineId: done.id, taskIds: ["task"] } } as DoneItemV1;
  const read = () => finishedPicture("task", ["fixture"], [done], [item]);
  expect(read()).toBeNull();
  done.state = "completed";
  expect(read()).toEqual(item.frame);
  done.state = "closed";
  done.runs[0]!.attempts[0]!.state = "failed";
  expect(read()).toBeNull();
  done.state = "completed";
  item.project = "other";
  expect(read()).toBeNull();
  item.project = done.project;
  item.refs.taskIds = [];
  expect(read()).toBeNull();
});
