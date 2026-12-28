import { createPipelineFromRequest, expect, harness, loadPipelines, patchPipeline, RUN_STAGES, savePipelines, test } from "./engine.fixture";
import { createTask, patchTask } from "@/lib/tasks/commands";
import { loadTasks, saveTasks } from "@/lib/tasks/store";
import { displayTaskColor } from "@/lib/tasks/taskIconSuggest";
import { TASK_COLOR_RULE } from "@/lib/tasks/colorRule";
import { isPipeline } from "./storedRecord";

const name = "🛤".repeat(28);
const doing = "Я".repeat(32);
test("task names are optional, survive storage and leave with a replaced title", () => {
  const make = (extra: object) => createTask([], { text: "A task", project: "fixture", placement: "unplaced", ...extra }, [],
    { id: () => "first", now: () => "2026-01-01T00:00:00Z" });
  expect(make({})).toMatchObject({ ok: true, task: { text: "A task" } });
  for (const invalid of [name + "x", "line\nbreak", "", null, 2]) {
    expect(make({ name: invalid })).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("28") });
  }
  const made = make({ name });
  if (!made.ok) throw new Error(made.error);
  saveTasks(made.tasks);
  expect(loadTasks()[0]?.name).toBe(name);
  const updated = patchTask(made.tasks, made.task.id, { text: "New title" });
  if (!updated.ok) throw new Error(updated.error);
  expect(updated.task.name).toBeUndefined();
});

test("pipeline names and activity lines survive graph editing, validation and reload", async () => {
  const h = harness();
  savePipelines([]);
  const stage = { ...RUN_STAGES[1], id: "build", next: null, doing };
  const draft = { task: "Preserve graph", name, repoDir: "/repo", autoStart: false, stages: [stage] as never };
  for (const bad of [{ name: name + "x" }, { stages: [{ ...stage, doing: doing + "x" }] as never }]) {
    expect((await createPipelineFromRequest({ ...draft, ...bad }, h.ports)).status).toBe(400);
  }
  expect(loadPipelines()).toHaveLength(0);
  const created = await createPipelineFromRequest(draft, h.ports);
  if (!created.pipeline) throw new Error(created.error);
  const id = created.pipeline.id;
  const add = (activity: string) => patchPipeline(id, { action: "add-stage", stage: { ...stage, id: "check", doing: activity } as never }, h.ports);
  expect((await add(doing + "x")).error).toContain("32");
  expect(loadPipelines()[0]?.stages).toHaveLength(1);
  expect((await add("Checking changes")).error).toBeUndefined();
  const saved = loadPipelines()[0]!;
  expect(saved.name).toBe(name);
  expect(saved.stages.map(row => row.doing)).toEqual([doing, "Checking changes"]);
  expect(isPipeline(saved)).toBe(true);
  expect(isPipeline({ ...saved, name: name + "x" })).toBe(false);
  expect(isPipeline({ ...saved, stages: [{ ...saved.stages[0], doing: doing + "x" }] })).toBe(false);
});

test("explicit colour wins and every named icon has the inverse colour", () => {
  for (const rule of TASK_COLOR_RULE) for (const icon of rule.icons) expect(displayTaskColor(null, icon, "")).toBe(rule.color);
  expect(displayTaskColor("teal", "bug", "")).toBe("teal");
  expect(displayTaskColor(undefined, undefined, "Fix bug")).toBe("coral");
  expect(displayTaskColor(null, "unlisted", "Fix bug")).toBeNull();
});
