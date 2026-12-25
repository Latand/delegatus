import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { withTaskDue } from "@/lib/tasks/taskDue.fixture";
import * as fixture from "./legatusAuthority.fixture";

/*
 * Whom and what a Legatus call reaches, however it was addressed, and the way
 * back from each write (docs/design/legatus/authority.md).
 */

const { agentIn, legatusSwitch, LEGATUS, operatorUndo, ORCHESTRATORS, project, projectAt, projectDir, rig, seat, seatedProject, seatedProjectDir } = fixture;
const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
const { createTask } = await import("@/lib/tasks/commands");
const { listLegatusChanges } = await import("@/lib/orchestrator/legatusChanges");
const { readLegatusSubject } = await import("@/lib/orchestrator/legatusSubjects");
const { legatusGrant } = await import("@/lib/orchestrator/legatusAuthority");
const { LegatusRefusal, withLegatusExecution } = await import("@/lib/orchestrator/legatusExecution");
const { recordLegatusCall } = await import("./legatusManagement");
const { agentRegistry } = await import("@/lib/agent/registry");
const { loadPipelines, withPipelineRecordMutation } = await import("@/lib/pipelines/store");
const { pendingSeatAgenda } = await import("@/lib/monitor/seatAgenda");
const { readSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
const { mergeOnReviewSetting } = await import("@/lib/projects/settings");
const { cloudEnvironmentSelection } = await import("@/lib/projects/codexCloudEnvironments");
const { accountProjectBindings } = await import("@/lib/accounts/projectBindings");
const { createManagedCodexAccount } = await import("@/lib/accounts/codex");
const { projectWorkerLimit } = await import("@/lib/operator/workerLimit");
const { readOperatorSettings, updateOperatorSettings } = await import("@/lib/operator/settings");
const { boardFor } = await import("@/lib/board/store");
const { readAttentionDismissals } = await import("@/lib/attention/dismissals");
const { appendBridgeReports, readBridgeReportLog } = await import("@/lib/bridge/store");
const { applyConversationAction } = await import("@/lib/conversation/actions");
const { setConversationHostDependenciesForTests } = await import("@/app/api/conversation-host/dependencies");

const managementReason = "The operator asked for the backlog to be sorted.";
const latest = () => listLegatusChanges({ limit: 1 }).changes[0]!;
const notices = (of: string, id: string) => pendingSeatAgenda(of, 200).filter(item => item.kind === "legatus-change" && item.ref === id);
let keys = 0;
const key = () => `legatus-reach-${keys += 1}`;
const act = async (tool: string, args: Record<string, unknown>) => {
  const answer = await rig().call(tool, { clientRequestId: key(), managementReason, ...args });
  if (!answer.ok) throw new Error(`${tool} was refused: ${JSON.stringify(answer)}`);
  return latest();
};
type Author = "legatus" | "operator";
const AUTHORS: Author[] = ["legatus", "operator"];
const undo = async (author: Author, changeId: string) => {
  if (author === "operator") expect(await operatorUndo(changeId)).toMatchObject({ status: 200, body: { change: { id: changeId, undo: "undone", undoneBy: "operator" } } });
  else expect(await rig().call("legatus_changes", { clientRequestId: key(), action: "undo", changeId, managementReason: "Not needed." })).toMatchObject({ ok: true, change: { id: changeId, undo: "undone", undoneBy: "legatus" } });
};
const addCard = (of: string, text: string) => mutateTasksFile(state => {
  const outcome = createTask(state.tasks, { project: of, text, placement: "unplaced" });
  if (!outcome.ok) throw new Error(outcome.error);
  return { state: { ...state, tasks: outcome.tasks }, result: outcome.task.id };
});
const card = (id: string) => loadTasks().find(task => task.id === id)!;

const repository = path.join(fixture.sandbox, "repository");
fs.mkdirSync(repository);
const git = (...args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
git("init", "-q", "-b", "main");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "-q", "--allow-empty", "-m", "Fixture base");
const lane = (id: string) => loadPipelines().find(row => row.id === id)!;
const draft = async () => ((await act("create_pipeline", { task: "Tidy the parser", spec: "Tidy the parser module.", repoDir: repository, baseRef: git("rev-parse", "HEAD"), autoStart: false,
  src: fixture.transcriptOf("legatus-one"), stages: [{ id: "build", kind: "run", prompt: "Tidy it.", next: "check" }, { id: "check", kind: "run", prompt: "Check it.", next: null }] })).subject as { id: string }).id;

/** A lane that asks for the operator, so there is a flag to clear. */
const waiting = async () => { const id = await draft(); await withPipelineRecordMutation(id, (row, persist) => { row!.state = "needs_decision"; persist(); }); return id; };

const beta = agentIn("beta-agent", seatedProject, seatedProjectDir), alpha = agentIn("alpha-agent", project, projectDir);

beforeEach(() => { seat(LEGATUS); legatusSwitch(true); seat(ORCHESTRATORS[0], seatedProject); });
afterAll(fixture.closeFixture);

describe("a project by its name and by its key", () => {
  const account = createManagedCodexAccount("Named account").id;
  const writes: [string, string, (of: string) => Record<string, unknown>, (of: string) => unknown, unknown][] = [
    ["a card", "create_task", of => withTaskDue({ project: of, text: "Named once" }), of => loadTasks().filter(task => task.project === of && task.text === "Named once").length, 1],
    ["the tick", "seat_tick_settings", of => ({ project: of, wakeIntervalMinutes: 120, reason: "A quiet week" }), of => readSeatTickSettings(of).wakeIntervalMinutes, 120],
    ["the worker limit", "role_presets", of => ({ workerLimit: { project: of, value: 5, reason: "A big batch" } }), of => projectWorkerLimit(of)?.value ?? null, 5],
    ["a project setting", "manage_settings", of => ({ action: "set", area: "project", project: of, values: { mergeOnReview: !mergeOnReviewSetting(seatedProject).enabled } }), of => mergeOnReviewSetting(of).enabled, undefined],
    ["an allowed account", "account_project_binding", of => ({ action: "add", engine: "codex", accountId: account, project: of }), of => accountProjectBindings().filter(row => row.accountId === account && row.project === of).length, 1],
    ["a cloud environment", "codex_cloud_environment", of => ({ action: "set", project: of, accountId: account, environmentId: "asenvcfg_fixture", expectedRevision: cloudEnvironmentSelection(seatedProject, account).revision }),
      of => cloudEnvironmentSelection(of, account).environmentId || null, "asenvcfg_fixture"],
  ];
  const seen = async (tool: string, args: Record<string, unknown>, stored: () => unknown) => {
    const was = stored(), change = await act(tool, args), after = stored();
    expect(notices(seatedProject, change.id)).toHaveLength(1);
    await undo("legatus", change.id);
    expect(stored()).toEqual(was);
    return { was, after, project: change.project, projects: change.projects, subject: change.subject.kind, before: change.before, changed: Object.keys(change.after ?? {}).sort() };
  };

  test.each(writes)("%s: both write one project, keep the same record, tell its seat once and return", async (_name, tool, args, stored, value) => {
    const byKey = await seen(tool, args(seatedProject), () => stored(seatedProject)), byName = await seen(tool, args("beta"), () => stored(seatedProject));
    expect(byName).toEqual(byKey);
    expect(byName).toMatchObject({ project: seatedProject, projects: [seatedProject] });
    expect(byName.after).not.toEqual(byName.was);
    if (value !== undefined) expect(byName.after).toEqual(value);
    expect(byName.changed.length).toBeGreaterThan(0);
  });

  test.each(writes)("%s: a name nobody has, or two projects have, writes and records nothing", async (_name, tool, args, stored) => {
    if (!fs.existsSync(path.join(fixture.sandbox, "two"))) { projectAt("gamma", "one/gamma"); projectAt("gamma", "two/gamma"); }
    const was = [stored(seatedProject), stored(project)], before = latest()?.id;
    expect(await rig().call(tool, { clientRequestId: key(), managementReason, ...args("no such project") })).toMatchObject({ ok: false, code: "unknown_project" });
    expect(await rig().call(tool, { clientRequestId: key(), managementReason, ...args("gamma") })).toMatchObject({ ok: false, code: "ambiguous_project" });
    expect([stored(seatedProject), stored(project)]).toEqual(was);
    expect(latest()?.id).toBe(before!);
  });

  test("its changes are listed by either", async () => {
    await act("manage_settings", { action: "set", area: "project", project: "beta", values: { mergeOnReview: !mergeOnReviewSetting(seatedProject).enabled } });
    const list = async (of: string) => ((await rig().call("legatus_changes", { clientRequestId: key(), action: "list", project: of })) as unknown as { changes: { id: string }[] }).changes.map(row => row.id);
    expect(await list("beta")).toEqual(await list(seatedProject));
    expect(await list("beta")).toContain(latest().id);
  });
});

describe("an agent by every address its tool takes", () => {
  const resumed: string[] = [];
  beforeEach(() => {
    resumed.length = 0;
    setConversationHostDependenciesForTests({ applyConversationAction: request => applyConversationAction(request, { registry: agentRegistry, structuredEnabled: () => false,
      dispatchStructuredControl: async () => null, onResumed: () => {}, resumeConversation: async transcript => { resumed.push(transcript); return { ok: true, target: null, outcome: "resumed" }; } }) });
  });
  afterEach(() => setConversationHostDependenciesForTests(null));

  test.each([
    ["conversationId", () => ({ conversationId: beta.id })],
    ["transcriptPath", () => ({ transcriptPath: beta.path })],
    ["selectedContext", () => ({ selectedContext: { version: 1, state: "selected", conversationId: beta.id, capturedAt: "2026-12-01T09:00:00.000Z" } })],
  ] as const)("a control by %s names the agent and its project, and tells that seat once", async (_name, address) => {
    const change = await act("conversation_action", { action: "resume", ...address() });
    expect(resumed).toEqual([beta.path]);
    expect(change).toMatchObject({ phase: "accepted", project: seatedProject, projects: [seatedProject], subject: { kind: "agent", id: beta.id } });
    expect(notices(seatedProject, change.id)).toHaveLength(1);
    expect(notices(project, change.id)).toHaveLength(0);
  });

  const hidden = () => [boardFor(seatedProject).prefs.hidden.includes(beta.path), boardFor(project).prefs.hidden.includes(alpha.path)];
  test.each(AUTHORS)("one archive over two projects is recorded and told in both, and the undo by %s returns both", async author => {
    const change = await act("conversation_action", { action: "archive", targets: [{ conversationId: beta.id }, { transcriptPath: alpha.path }] });
    expect(hidden()).toEqual([true, true]);
    expect(change).toMatchObject({ phase: "accepted", project: null, projects: [project, seatedProject].sort(), subject: { kind: "archive" }, before: { archived: [] }, after: { archived: [alpha.path, beta.path].sort() } });
    for (const of of [project, seatedProject]) {
      expect(notices(of, change.id)).toHaveLength(1);
      expect(listLegatusChanges({ project: of, limit: 1 }).changes[0]!.id).toBe(change.id);
    }
    await undo(author, change.id);
    expect(hidden()).toEqual([false, false]);
  });

  test.each([["conversationId", () => ({ conversationId: beta.id })], ["path", () => ({ path: beta.path })]] as const)("a mark cleared by %s names the conversation and its project", async (_name, address) => {
    const change = await act("dismiss_attention", { target: { kind: "conversation", ...address() } });
    expect(change).toMatchObject({ action: "dismiss", project: seatedProject, subject: { kind: "attention", keys: [beta.id] }, before: { [beta.id]: null }, after: { [beta.id]: { conversationId: beta.id } } });
    expect(notices(seatedProject, change.id)).toHaveLength(1);
    // Bringing the flag back is a write too, and its undo returns the very record it removed.
    const mark = () => readAttentionDismissals().records.find(record => record.subject === beta.id) ?? null, cleared = mark();
    const returned = await act("dismiss_attention", { target: { kind: "conversation", ...address() }, undo: true });
    expect(mark()).toBeNull();
    await undo("operator", returned.id);
    expect(mark()).toEqual(cleared);
    await undo("legatus", change.id);
    expect(mark()).toBeNull();
  });

  test("an address that names no project is refused to a Legatus that acts for one member", async () => {
    const live = legatusGrant(() => ({ conversationId: LEGATUS }), managementReason)!, before = latest()?.id;
    let ran = false;
    const call = withLegatusExecution({ ...live, installation: () => { throw new LegatusRefusal("out of reach", "legatus_reach"); } }, () =>
      recordLegatusCall("conversation_action", { clientRequestId: key(), action: "resume", conversationId: beta.id }, () => { ran = true; return {}; }, async () => ({ subject: { kind: "agent", id: beta.id }, projects: ["project_unresolved"] })));
    await expect(call).rejects.toMatchObject({ details: { code: "legatus_reach" } });
    expect(ran).toBe(false);
    expect(latest()?.id).toBe(before!);
  });
});

describe.each(AUTHORS)("the way back, taken by %s", author => {
  const returns = async (change: ReturnType<typeof latest>, before: Record<string, unknown>) => {
    expect(change).toMatchObject({ phase: "accepted", before });
    await undo(author, change.id);
    expect(readLegatusSubject(change.subject)).toMatchObject(before);
  };

  test("a lane's flag: the mark from before, with its own time and author", async () => {
    const pipelineId = await waiting(), target = { kind: "pipeline", pipelineId };
    await returns(await act("dismiss_attention", { target }), { [`pipeline:${pipelineId}`]: null });
    expect(lane(pipelineId).dismissedAt ?? null).toBeNull();

    const earlier = { dismissedAt: "2026-12-01T08:00:00.000Z", dismissedBy: { kind: "operator" } };
    await withPipelineRecordMutation(pipelineId, (row, persist) => { Object.assign(row!, earlier); persist(); });
    await returns(await act("dismiss_attention", { target, undo: true }), { [`pipeline:${pipelineId}`]: earlier });
    expect(lane(pipelineId)).toMatchObject(earlier);
  });

  test("a report's question", async () => {
    appendBridgeReports([{ key: `question-${author}`, class: "question", at: "2026-12-01T09:45:00Z", body: "Which one?", project: seatedProject, targetSeatConversationId: ORCHESTRATORS[0] }]);
    const { seq } = readBridgeReportLog().reports.at(-1)!;
    const change = await act("dismiss_attention", { target: { kind: "report", seq } });
    expect(change.project).toBe(seatedProject);
    await returns(change, { [`report:${seq}`]: null });
    expect((readBridgeReportLog().resolvedAsks ?? []).filter(row => row.seq === seq)).toEqual([]);
  });

  test("a mark that moved since stays as it is", async () => {
    const pipelineId = await waiting(), change = await act("dismiss_attention", { target: { kind: "pipeline", pipelineId } });
    await withPipelineRecordMutation(pipelineId, (row, persist) => { row!.dismissedAt = "2026-12-24T08:00:00.000Z"; persist(); });
    if (author === "operator") expect(await operatorUndo(change.id)).toMatchObject({ status: 409, body: { code: "changed_since" } });
    else expect(await rig().call("legatus_changes", { clientRequestId: key(), action: "undo", changeId: change.id, managementReason: "Not needed." })).toMatchObject({ ok: false, code: "changed_since" });
    expect(lane(pipelineId).dismissedAt).toBe("2026-12-24T08:00:00.000Z");
  });

  test("a card's link to a pipeline", async () => {
    const pipelineId = await draft(), taskId = await addCard(project, `Linked for ${author}`), was = card(taskId);
    const change = await act("link_task_to_pipeline", { taskId, pipelineId });
    expect(card(taskId).assignments).toHaveLength(1);
    expect(change).toMatchObject({ project, subject: { kind: "task-link", taskId } });
    await returns(change, { link: null });
    expect(card(taskId).assignments).toEqual([]);
    expect(card(taskId).status).toBe(was.status);
  });

  test("a language and a time zone set for the first time go back to unset; a detected language stays detected", async () => {
    updateOperatorSettings({ locale: null, timeZone: null });
    const set = (values: Record<string, unknown>) => act("manage_settings", { action: "set", area: "installation", values });
    await returns(await set({ locale: "uk" }), { locale: null });
    expect(readOperatorSettings().locale).toBeNull();
    await returns(await set({ timeZone: "Europe/Kyiv" }), { timeZone: null });
    expect(readOperatorSettings().timeZone).toBeNull();
    updateOperatorSettings({ locale: "en", source: "detected" });
    await returns(await set({ locale: "uk" }), { locale: "en" });
    expect(readOperatorSettings().locale).toMatchObject({ value: "en", source: "detected" });
  });

  test("the order of stages and a draft's text", async () => {
    const pipelineId = await draft();
    await returns(await act("pipeline_action", { pipelineId, action: "reorder-stage", stageIds: ["check", "build"] }), { order: ["build", "check"] });
    expect(lane(pipelineId).stages.map(stage => stage.id)).toEqual(["build", "check"]);
    await returns(await act("pipeline_action", { pipelineId, action: "update-draft", task: "Tidy the lexer", spec: "Tidy the lexer module." }), { task: "Tidy the parser", spec: "Tidy the parser module." });
    expect(lane(pipelineId)).toMatchObject({ task: "Tidy the parser", spec: "Tidy the parser module." });
  });

  test("the card and the lane name who took it", async () => {
    const actor = author === "operator" ? { kind: "operator" } : { kind: "agent", role: "legatus", conversationId: LEGATUS };
    const taskId = await addCard(project, `Finished for ${author}`);
    await undo(author, (await act("update_task", { taskId, status: "done" })).id);
    expect(card(taskId)).toMatchObject({ status: "inbox", statusBy: { actor, from: "done" } });

    const pipelineId = await draft();
    await undo(author, (await act("pipeline_action", { pipelineId, action: "override-stage", stageId: "build", prompt: "Tidy it, tests first." })).id);
    expect(lane(pipelineId).graphEdits!.at(-1)).toMatchObject({ action: "override-stage", actor });

    const parked = await waiting();
    await undo(author, (await act("pipeline_action", { pipelineId: parked, action: "pause", reason: "Wait for the release." })).id);
    expect(lane(parked).state).toBe("needs_decision");
    expect(lane(parked).stateDetail).toContain(author === "operator" ? "operator" : LEGATUS);
  });
});
