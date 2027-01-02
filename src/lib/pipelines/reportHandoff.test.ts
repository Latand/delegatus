import { Database, create, durableStageTurnEvidence, engineModule, expect, fs, harness, loadPipelines, path, savePipelines, test, tickPipelines } from "./engine.fixture";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { tickPipelinesController } from "./controllerPass";
import { statePath } from "@/lib/configDir";
import { stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { wakePipelineReport } from "@/lib/state/sqliteStateStore";
import { findPipelineRecord, pipelineIdentity, selectPipelineControllerWork } from "./store";

const FINISHED = 400;
const RUNNING = 43;
const STAGES = [
  { id: "build", kind: "run", role: { roleId: "builder" }, access: "read-write", prompt: "Build {{task}}", next: "check" },
  { id: "check", kind: "run", role: { roleId: "reviewer" }, engine: "codex", access: "read-only", prompt: "Check {{prev.output}}", next: null },
] as const;

/** Native transcript records of a turn that is still open and of its end. */
const records = {
  claude: {
    open: (timestamp: string) => ({ type: "assistant", timestamp, message: { role: "assistant", stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "tool", name: "Bash", input: { command: "true" } }] } }),
    end: (timestamp: string, text: string) => ({ type: "assistant", timestamp, message: { role: "assistant", stop_reason: "end_turn",
      content: [{ type: "text", text }] } }),
  },
  codex: {
    open: (timestamp: string) => ({ type: "event_msg", timestamp, payload: { type: "task_started" } }),
    end: (timestamp: string, text: string) => ({ type: "event_msg", timestamp, payload: { type: "task_complete", last_agent_message: text } }),
  },
};

const database = <T>(run: (db: Database) => T): T => {
  const db = new Database(statePath("state.sqlite"));
  try { return run(db); } finally { db.close(); }
};
const finishedQueued = () => database(db => db.query<{ n: number }, []>(
  "SELECT count(*) AS n FROM pipeline_tick_work WHERE row_key LIKE 'finished-%'").get()!.n);

/* Each pass costs one simulated second. The report cases omit the host
   signal to exercise the watchdog. A final message alone needs the signal. */
test.each([
  { engine: "claude", workSeconds: 6, source: "report" }, { engine: "codex", workSeconds: 6, source: "report" },
  { engine: "claude", workSeconds: 180, source: "report" }, { engine: "codex", workSeconds: 180, source: "report" },
  { engine: "claude", workSeconds: 6, source: "message" }, { engine: "codex", workSeconds: 6, source: "message" },
  { engine: "codex", workSeconds: 6, source: "background" },
] as const)("43 running and 400 finished lanes, $engine $source after $workSeconds seconds", async ({ engine, workSeconds, source }) => {
  const h = harness();
  const spawn = h.ports.spawnAgent;
  h.ports.spawnAgent = async (...args) => ({ ...await spawn(...args), paneId: null });
  const role = h.ports.roleLookup!;
  h.ports.roleLookup = id => id === "builder" && engine === "claude" ? { ...role("architect")!, access: "read-write" } : role(id);
  const { id } = await create(h.ports, [{ ...STAGES[0], engine }, STAGES[1]] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const lane = () => findPipelineRecord(id)!;
  const build = () => lane().runs[0]!.attempts[0]!;
  const started = () => lane().runs.find(run => run.stageId === "check")!.attempts[0]?.agentPath;
  expect(build()).toMatchObject({ state: "running", effectiveRole: { engine } });

  let now = Date.parse(h.ports.now());
  h.ports.now = () => new Date(now).toISOString();
  const template = lane();
  const running = Array.from({ length: RUNNING - 1 }, (_, i) => {
    const peer = structuredClone(template);
    const key = `running-${i}`;
    Object.assign(peer, pipelineIdentity(key, peer.task, peer.repoDir), { id: key, taskIds: [key], delivery: undefined });
    Object.assign(peer.runs[0]!.attempts[0]!, { launchId: key, conversationId: key, agentPath: `/codex/${key}.jsonl` });
    return peer;
  });
  // Finished lanes retain their last Git obligation until the controller visits them.
  const finished = Array.from({ length: FINISHED }, (_, i) => {
    const done = structuredClone(template);
    Object.assign(done, { id: `finished-${i}`, state: i % 2 ? "closed" : "completed", cursor: null, taskIds: ["done"],
      closedAt: i % 2 ? h.ports.now() : null, hiddenAt: i % 2 ? h.ports.now() : null,
      ...pipelineIdentity(`finished-${i}`, done.task, done.repoDir), delivery: undefined,
      terminalReap: { rounds: 1, stopped: 1, lastAt: h.ports.now(), settledAt: h.ports.now(), settledAttempts: ["build:1"] } });
    Object.assign(done.runs[0]!.attempts[0]!, { state: "passed", launchId: `finished-launch-${i}`, conversationId: `finished-conversation-${i}`,
      agentPath: `/codex/finished-${i}.jsonl`, completedAt: h.ports.now(), verdict: { status: "pass" } });
    return done;
  });
  // The fixture's Git answers for the first stored lane, which is now a finished one.
  const exec = h.ports.exec, branch = lane().branch;
  h.ports.exec = async (...args) => {
    const result = await exec(...args);
    return { ...result, stdout: result.stdout.replaceAll(finished[0]!.branch, branch) };
  };
  const active = h.ports.conversationAgentActive;
  h.ports.conversationAgentActive = async conversation =>
    conversation.startsWith("running-") || active(conversation);
  savePipelines([...finished, ...running, template]);
  database(db => db.query("UPDATE pipeline_tick_work SET dirty=0,due_at=?").run(now - 60_000));
  expect(finishedQueued()).toBe(FINISHED);

  const transcript = path.join(process.env.TMPDIR!, `report-handoff-${engine}-${workSeconds}-${source}.jsonl`);
  const append = (record: object) => fs.appendFileSync(transcript, JSON.stringify(record) + "\n");
  const stagePath = build().agentPath, evidence = h.ports.durableTurnEvidence;
  h.ports.durableTurnEvidence = (kind, pathname, ...args) => pathname === stagePath
    ? durableStageTurnEvidence(kind, transcript, ...args) : evidence(kind, pathname, ...args);
  const pass = async () => {
    now += 1_000;
    await tickPipelinesController([], h.ports);
    await settlePipelineControllerJobs();
  };

  now += 1_000;
  append(records[engine].open(h.ports.now()));
  if (source !== "message") {
    const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Built" },
      { kind: "agent", conversationId: build().conversationId!, role: "builder" }, h.ports);
    expect(report.error).toBeUndefined();
  }
  for (let second = 0; second < workSeconds; second++) {
    if (second % 30 === 29) append(records[engine].open(h.ports.now()));
    await pass();
    expect(build().completedAt).toBeNull();
    expect(started()).toBeUndefined();
  }

  expect(loadPipelines().filter(row => row.state === "running")).toHaveLength(RUNNING);
  const text = source === "message" ? 'Built.\n```json\n{"status":"pass","findings":[]}\n```' : "Done";
  append(records[engine].end(h.ports.now(), text));
  const endedAt = now;
  if (source !== "report") {
    await wakePipelineReport(statePath("state.sqlite"), build().conversationId!);
    expect((await selectPipelineControllerWork(now, []))[0]).toMatchObject({ row_key: id, priority: "report" });
  }
  if (source === "background") {
    const read = h.ports.durableTurnEvidence;
    h.ports.durableTurnEvidence = async (...args) => {
      const result = await read(...args);
      return result && { ...result, backgroundTasks: [{ id: "worker", kind: "command", startedAt: endedAt, expiresAt: null }] };
    };
    for (let i = 0; i < 16; i++) await pass();
    expect(build()).toMatchObject({ state: "running", completedAt: null, verdict: null });
    expect(build().backgroundWait).toBeDefined();
    expect(started()).toBeUndefined();
    return;
  }
  while (!started() && now - endedAt < 15_000) await pass();
  expect(build()).toMatchObject({ state: "passed", verdict: { status: "pass" } });
  if (source === "message") expect(build().report).toBeFalsy();
  else expect(build().report?.verdict.status).toBe("pass");
  const settledMs = Date.parse(build().completedAt!) - endedAt;
  console.info("handoff", { engine, source, workSeconds, settledMs, startedMs: started() ? now - endedAt : null });
  expect(settledMs).toBeGreaterThanOrEqual(0);
  expect(settledMs).toBeLessThanOrEqual(15_000);
  expect(started()).toBeString();
  if (workSeconds > FINISHED / 3) expect(finishedQueued()).toBe(0);
}, 240_000);

const HEAD = "7".repeat(40);
const delivery = (extra: object) => ({ target: { repository: "example.invalid/owner/repo", remote: "origin", branch: "refs/heads/pipeline/finished" },
  disposition: "owner", publish: "enabled", ownerId: "", epoch: 1, active: true, journal: [], ...extra });
const merge = (state: string, extra: object = {}) => ({ state, by: null, repository: "owner/repo", prNumber: 7, policyChangedAt: "2026-12-20T00:00:00.000Z",
  reviewedHead: HEAD, chain: [HEAD], updates: [], seenChecks: [], head: null, headSeenAt: null, lastChecks: null, readAt: null, nextReadAt: null,
  requestedAt: "2026-12-20T00:00:00.000Z", mergedHead: null, mergeCommit: null, method: null, mergedAt: null, attempts: 0, reason: null,
  blockedAt: null, updatedAt: "2026-12-20T00:00:00.000Z", ...extra });
const operation = (state: string, extra: object = {}) => delivery({ operation: { id: "publication", sha: HEAD, epoch: 1, state, ...extra } });

/* The debt is set on an otherwise settled finished lane and later paid. */
test.each([
  { debt: "a resident host", state: "completed", owes: {}, paid: {} },
  { debt: "a resident host", state: "closed", owes: {}, paid: {} },
  { debt: "Git retirement", state: "completed", owes: {}, paid: {} },
  { debt: "a queued merge", state: "completed", owes: { merge: merge("queued") }, paid: { merge: merge("merged") } },
  { debt: "a merge being refreshed", state: "completed", owes: { merge: merge("refreshing", { refresh: { attempt: 0, base: HEAD, head: HEAD,
    key: "refresh", digest: "a".repeat(64), requestedAt: "2026-12-20T00:00:00.000Z", pipelineId: null } }) }, paid: { merge: merge("cancelled") } },
  { debt: "an uncertain merge", state: "closed", owes: { merge: merge("blocked", { effectUncertain: true }) }, paid: { merge: merge("merged") } },
  { debt: "a pull request refresh", state: "completed", owes: { delivery: delivery({ pendingPullRequestRefresh: { epoch: 1, sha: HEAD, number: 7, summary: "Passed" } }) },
    paid: { delivery: delivery({}) } },
  { debt: "a running publication", state: "completed", owes: { delivery: operation("running") },
    paid: { delivery: operation("settled", { result: { ok: true, sha: HEAD, remote: "published" } }) } },
])("a $state lane that owes $debt stays in the controller work until it is paid", async ({ debt, state, owes, paid }) => {
  const h = harness();
  await create(h.ports, [STAGES[1]] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const at = h.ports.now();
  const host = debt === "a resident host", git = debt === "Git retirement";
  // An existing receipt directory that refuses its retirement write.
  const launch = "owed-launch", receipt = stageGitReceiptDirectory(launch), owner = path.join(receipt, "owner");
  if (git) fs.mkdirSync(owner, { recursive: true });
  let resident = host;
  h.ports.stageHostResident = async () => resident;
  h.ports.conversationAgentActive = async () => resident;
  const own = (fields: { delivery?: object }) => fields.delivery ? { ...fields, delivery: { ...fields.delivery, ownerId: lane.id } } : fields;
  Object.assign(lane, { state, cursor: null, taskIds: ["done"], closedAt: state === "closed" ? at : null,
    terminalReap: host ? undefined : { rounds: 1, stopped: 1, lastAt: at, settledAt: at, settledAttempts: ["check:1"] }, ...own(owes) });
  Object.assign(lane.runs[0]!.attempts[0]!, { state: "passed", completedAt: at, verdict: { status: "pass" }, launchId: launch, paneId: null });
  savePipelines([lane]);
  const current = () => loadPipelines()[0]!;
  const queued = () => database(db => db.query("SELECT 1 FROM pipeline_tick_work WHERE row_key=?").get(lane.id) !== null);
  const retired = () => database(db => !!db.query(
    "SELECT 1 FROM pipeline_report_wait WHERE row_key=? AND launch_id=? AND git_retired=1").get(lane.id, launch));
  let now = Date.parse(at);
  h.ports.now = () => new Date(now).toISOString();
  const passes = async () => {
    for (let i = 0; i < 6; i++) {
      now += 31_000;
      await tickPipelinesController([], h.ports).catch(error => { if (!git) throw error; });
      await settlePipelineControllerJobs();
    }
  };
  await passes();
  expect(queued()).toBe(true);
  expect(retired()).toBe(!git);

  resident = false;
  if (git) fs.rmdirSync(owner);
  if (Object.keys(paid).length) savePipelines([{ ...current(), ...own(paid) } as never]);
  await passes();
  expect(current().terminalReap?.settledAt).toBeString();
  expect(retired()).toBe(true);
  expect(queued()).toBe(false);
});
