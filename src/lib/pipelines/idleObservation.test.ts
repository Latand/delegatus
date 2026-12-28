import { BUILD_ONLY, create, Database, expect, harness, path, pipelineIdentity, savePipelines, test } from "./engine.fixture";
import { forgeSuccessors } from "../state/pipelineControllerSchedule";
import { PARKED_BACKSTOP_MS, tickPipelinesController } from "./controllerPass";
import { selectForgePipelines, selectPipelineControllerWork } from "./store";

test("quiet lanes sleep across a restart and an old writer wakes only its changed lane", async () => {
  const h = harness();
  const lane = await create(h.ports, BUILD_ONLY as never);
  const at = Date.parse("2026-10-25T00:00:00Z");
  h.ports.now = () => new Date(at).toISOString();
  const rows = ["paused", "needs_decision", "paused"].map((state, index) => {
    const row = structuredClone(lane);
    row.id = "idle-" + index;
    Object.assign(row, pipelineIdentity(row.id, row.task, row.repoDir));
    row.state = state as "paused" | "needs_decision";
    row.cursor = null;
    row.runs = row.runs.map(run => ({ ...run, attempts: [] }));
    row.delivery = undefined;
    row.publication = "internal";
    // Only the third lane carries an explicit deadline, 20 s out.
    if (index === 2) row.provisioningWait = { startedAt: new Date(at).toISOString(), rounds: 1, retryAfter: new Date(at + 20_000).toISOString() };
    return row;
  });
  savePipelines(rows);
  await tickPipelinesController([], h.ports);
  expect(await selectPipelineControllerWork(at, [])).toEqual([]);
  expect(await selectForgePipelines("admission")).toEqual([]);
  const child = Bun.spawn([process.execPath, "-e", `
    import { selectPipelineControllerWork } from "./src/lib/pipelines/store";
    const quiet = await selectPipelineControllerWork(${at}, []);
    const due = await selectPipelineControllerWork(${at + 30_000}, []);
    const late = await selectPipelineControllerWork(${at + PARKED_BACKSTOP_MS}, []);
    console.log(JSON.stringify([quiet.length, due.map(row => row.row_key), late.length]));
  `], { env: { ...process.env, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" }, stdout: "pipe", stderr: "inherit" });
  expect(await child.exited).toBe(0);
  expect(JSON.parse(await new Response(child.stdout).text())).toEqual([0, ["idle-2"], 3]);
  const peer = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    const update = peer.query(`UPDATE state_rows SET value_json=json_set(value_json,
      '$.taskIds',json('["task"]'),'$.finishesTaskIds',json('["task"]'),'$.stateDetail',?)
      WHERE collection='pipelines' AND row_key='idle-1'`);
    update.run("first");
    expect((await selectPipelineControllerWork(at, [])).map(row => row.row_key)).toEqual(["idle-1"]);
    expect((await selectForgePipelines("finishes")).map(row => row.stateDetail)).toEqual(["first"]);
    update.run("second");
    expect((await selectForgePipelines("finishes")).map(row => row.stateDetail)).toEqual(["second"]);

    // A parked takeover can supersede an admission without being eligible
    // itself. One owner has claimed the same PR and the other only its branch.
    const target = { repository: "fixture", remote: "origin", branch: "refs/heads/topic", pr: 7 };
    const previous = { target, disposition: "owner" as const, publish: "disabled" as const,
      epoch: 1, active: false, ownerId: "previous", journal: [] };
    const put = peer.query(`UPDATE state_rows SET value_json=json_set(value_json,'$.delivery',json(?))
      WHERE collection='pipelines' AND row_key=?`);
    put.run(JSON.stringify({ ...previous, ownerId: "idle-0", epoch: 3, target: { ...target, pr: undefined } }), "idle-0");
    put.run(JSON.stringify({ ...previous, ownerId: "idle-1", epoch: 2, target: { ...target, branch: "refs/heads/peer" } }), "idle-1");
    expect(forgeSuccessors(peer, previous).map(row => row.row_key)).toEqual(["idle-0", "idle-1"]);
    expect(forgeSuccessors(peer, { ...previous, epoch: 3 })).toEqual([]);
  } finally { peer.close(); }
});
