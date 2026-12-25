import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { withTaskDue } from "@/lib/tasks/taskDue.fixture";
import * as fixture from "./legatusAuthority.fixture";

const { legatusSwitch, LEGATUS, project, rig, seat, seatedProject, SUCCESSOR, WORKER } = fixture;
const { loadTasks, mutateTasksFile } = await import("@/lib/tasks/store");
const { createTask, patchTask } = await import("@/lib/tasks/commands");
const { beginLegatusChange, finishLegatusChange, legatusChangeId, listLegatusChanges, readLegatusChange, undoLegatusChange } = await import("@/lib/orchestrator/legatusChanges");
const { projectForCwd } = await import("@/lib/scanner/describe");
const { legatusGrant } = await import("@/lib/orchestrator/legatusAuthority");
const { reconcileLegatusChanges } = await import("@/lib/orchestrator/legatusReconcile");
const { agentRegistry } = await import("@/lib/agent/registry");
const { loadPipelines } = await import("@/lib/pipelines/store");
const { pendingSeatAgenda } = await import("@/lib/monitor/seatAgenda");
const { mergeOnReviewSetting } = await import("@/lib/projects/settings");
const { readOperatorSettings } = await import("@/lib/operator/settings");
const { inactiveAccountIds } = await import("@/lib/accounts/inactiveAccounts");
const { createManagedCodexAccount, listCodexAccounts } = await import("@/lib/accounts/codex");
const { projectWorkerLimit } = await import("@/lib/operator/workerLimit");

const reason = "The operator asked for the backlog to be sorted.";
const latest = () => listLegatusChanges({ limit: 1 }).changes[0]!;
const card = (text: string) => loadTasks().filter(task => task.text === text);
let keys = 0;
const key = () => `legatus-call-${keys += 1}`;

beforeEach(() => { seat(LEGATUS); legatusSwitch(true); });
afterAll(fixture.closeFixture);

describe("the grant", () => {
  test("a managed write without a reason is refused and writes nothing", async () => {
    const before = listLegatusChanges().changes.length;
    const refused = await rig().call("create_task", withTaskDue({ clientRequestId: key(), project, text: "No reason given" }));
    expect(refused).toMatchObject({ ok: false, code: "management_reason_required" });
    expect(card("No reason given")).toEqual([]);
    expect(listLegatusChanges().changes).toHaveLength(before);
  });

  test("another agent cannot claim it, and its own calls pass unchanged", async () => {
    const claimed = await rig(WORKER).call("create_task", withTaskDue({ clientRequestId: key(), project, text: "Claimed", managementReason: reason }));
    expect(claimed).toMatchObject({ ok: false, code: "legatus_authority_ended" });
    expect(card("Claimed")).toEqual([]);
    expect(await rig(WORKER).call("legatus_changes", { clientRequestId: key(), action: "list" })).toMatchObject({ ok: false, code: "legatus_authority_ended" });
    const before = listLegatusChanges().changes.length;
    seat(fixture.ORCHESTRATORS[0], seatedProject);
    expect(await rig(WORKER).call("create_task", withTaskDue({ clientRequestId: key(), project: seatedProject, text: "A worker's own card" }))).toMatchObject({ ok: true });
    expect(listLegatusChanges().changes).toHaveLength(before);
  });

  test.each([["rotated", () => seat(SUCCESSOR)], ["switched off", () => legatusSwitch(false)], ["switched off and on", () => { legatusSwitch(false); legatusSwitch(true); }]] as const)(
    "a finished call repeated after the seat was %s answers no success under the old grant", async (name, end) => {
      const legatus = rig(), args = withTaskDue({ clientRequestId: key(), project, text: `Once ${name}`, managementReason: reason });
      expect(await legatus.call("create_task", args)).toMatchObject({ ok: true });
      end();
      const again = await legatus.call("create_task", args);
      if (name !== "switched off and on") expect(again).toMatchObject({ ok: false, code: "legatus_authority_ended" });
      expect(card(`Once ${name}`)).toHaveLength(1);
    });
});

describe("tasks in any project", () => {
  test("a created card is recorded once with its author and reason, shown to the project's seat, and undone", async () => {
    const legatus = rig(), args = withTaskDue({ clientRequestId: key(), project, text: "Sort the backlog", managementReason: reason });
    const created = await legatus.call("create_task", args);
    expect(created).toMatchObject({ ok: true, legatusChange: { undo: "ready" } });
    const [task] = card("Sort the backlog");
    const change = latest();
    expect(change).toMatchObject({ phase: "accepted", tool: "create_task", reason, project, before: null, subject: { kind: "task", id: task!.id }, designation: { conversationId: LEGATUS } });
    expect(change.after).toMatchObject({ text: "Sort the backlog" });
    expect(pendingSeatAgenda(project, 50).filter(item => item.kind === "legatus-change" && item.ref === change.id)).toHaveLength(1);
    expect(await legatus.call("create_task", args)).toMatchObject({ ok: true, replayed: true });
    expect(card("Sort the backlog")).toHaveLength(1);

    const undone = await legatus.call("legatus_changes", { clientRequestId: key(), action: "undo", changeId: change.id, managementReason: "The operator changed their mind." });
    expect(undone).toMatchObject({ ok: true, change: { id: change.id, undo: "undone", undoneBy: "legatus" } });
    expect(card("Sort the backlog")).toEqual([]);
    expect(latest()).toMatchObject({ tool: "legatus_changes", action: "undo", undoes: change.id, phase: "accepted", project });
  });

  test("an edit keeps the value before it; undo restores it, and never over a later edit", async () => {
    const made = await mutateTasksFile(state => {
      const outcome = createTask(state.tasks, { project, text: "Original wording", placement: "unplaced" });
      if (!outcome.ok) throw new Error(outcome.error);
      return { state: { ...state, tasks: outcome.tasks }, result: outcome.task };
    });
    const id = made.id, legatus = rig();
    const edit = async (text: string) => {
      expect(await legatus.call("update_task", { clientRequestId: key(), taskId: id, text, managementReason: reason })).toMatchObject({ ok: true });
      return latest();
    };
    const undo = (changeId: string) => legatus.call("legatus_changes", { clientRequestId: key(), action: "undo", changeId, managementReason: "Not needed." });
    const first = await edit("Clearer wording");
    expect(first).toMatchObject({ before: { text: "Original wording" }, after: { text: "Clearer wording" } });
    expect(await undo(first.id)).toMatchObject({ ok: true });
    expect(loadTasks().find(task => task.id === id)!.text).toBe("Original wording");
    expect(await undo(first.id)).toMatchObject({ ok: true, alreadyDone: true });

    const second = await edit("Another wording");
    await mutateTasksFile(state => {
      const later = patchTask(state.tasks, id, { text: "The operator's wording" }, undefined, { actor: "operator" });
      if (!later.ok) throw new Error(later.error);
      return { state: { ...state, tasks: later.tasks }, result: null };
    });
    expect(await undo(second.id)).toMatchObject({ ok: false, code: "changed_since" });
    expect(loadTasks().find(task => task.id === id)!.text).toBe("The operator's wording");
    expect(readLegatusChange(second.id)!.undone).toBeNull();
  });
});

describe("pipelines in any project", () => {
  test("a pipeline is created, paused and resumed by undo, and its creation undone by closing it", async () => {
    const repository = path.join(fixture.sandbox, "repository");
    fs.mkdirSync(repository);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "-q", "--allow-empty", "-m", "Fixture base");
    const legatus = rig(), pipeline = (id: string) => loadPipelines().find(row => row.id === id)!;
    const made = await legatus.call("create_pipeline", { clientRequestId: key(), task: "Tidy the parser", spec: "Tidy the parser module.", repoDir: repository, baseRef: git("rev-parse", "HEAD"),
      autoStart: false, src: fixture.transcriptOf("legatus-one"), stages: [{ id: "build", kind: "run", prompt: "Tidy it.", next: null }], managementReason: reason });
    expect(made).toMatchObject({ ok: true, legatusChange: { undo: "ready" } });
    const created = latest(), id = (created.subject as { id: string }).id;
    expect(created).toMatchObject({ tool: "create_pipeline", phase: "accepted", project: projectForCwd(repository), before: null, subject: { kind: "pipeline" } });

    const undo = (changeId: string) => legatus.call("legatus_changes", { clientRequestId: key(), action: "undo", changeId, managementReason: "Not now." });
    const edited = await legatus.call("pipeline_action", { clientRequestId: key(), pipelineId: id, action: "override-stage", stageId: "build", prompt: "Tidy it, tests first.", managementReason: reason });
    expect(edited).toMatchObject({ ok: true });
    expect(pipeline(id).stages[0]!.prompt).toBe("Tidy it, tests first.");
    expect(latest()).toMatchObject({ action: "override-stage", before: { "stage:build": { prompt: "Tidy it." } }, after: { "stage:build": { prompt: "Tidy it, tests first." } } });
    expect(await undo(latest().id)).toMatchObject({ ok: true });
    expect(pipeline(id).stages[0]!.prompt).toBe("Tidy it.");

    expect(await undo(created.id)).toMatchObject({ ok: true });
    expect(pipeline(id).state).toBe("closed");
  });

  test("a flag is cleared in a project no seat looks after, by Legatus and by no other agent", async () => {
    const { id } = loadPipelines().at(-1)!, target = { kind: "pipeline", pipelineId: id };
    expect(await rig(WORKER).call("dismiss_attention", { clientRequestId: key(), target })).toMatchObject({ ok: false });
    expect(await rig().call("dismiss_attention", { clientRequestId: key(), target, managementReason: reason })).toMatchObject({ ok: true });
    expect(latest()).toMatchObject({ tool: "dismiss_attention", action: "dismiss", phase: "accepted" });
  });
});

describe("the record", () => {
  const abandoned = async (subject: Parameters<typeof beginLegatusChange>[1]["subject"], now: number) => {
    const grant = legatusGrant(() => ({ conversationId: LEGATUS }), reason)!, id = legatusChangeId(LEGATUS, "conversation_action", key());
    await beginLegatusChange(grant, { id, tool: "conversation_action", action: "resume", projects: [project], subject, requestDigest: "digest", now });
    return id;
  };

  test("a call nobody came back from is settled once as unknown, and only when it is old enough", async () => {
    const now = Date.now(), old = await abandoned({ kind: "agent", id: WORKER }, now - 20 * 60_000), fresh = await abandoned({ kind: "agent", id: WORKER }, now);
    await reconcileLegatusChanges(agentRegistry(), 32, now);
    await reconcileLegatusChanges(agentRegistry(), 32, now);
    expect(readLegatusChange(old)).toMatchObject({ phase: "unknown" });
    expect(readLegatusChange(fresh)).toMatchObject({ phase: "admitted" });
    expect(pendingSeatAgenda(project, 50).filter(item => item.ref === old)).toHaveLength(1);
  });

  test("an older attempt's token stops working once a newer one takes its change over", async () => {
    const grant = legatusGrant(() => ({ conversationId: LEGATUS }), reason)!, id = legatusChangeId(LEGATUS, "conversation_action", key());
    const input = { id, tool: "conversation_action", action: "resume", projects: [project], subject: { kind: "agent" as const, id: WORKER }, requestDigest: "digest" };
    const first = await beginLegatusChange(grant, input), second = await beginLegatusChange(grant, input);
    if (first.state !== "running" || second.state !== "running") throw new Error("both attempts were expected to run");
    await finishLegatusChange(id, first.token, { phase: "accepted" });
    expect(readLegatusChange(id)).toMatchObject({ phase: "admitted" });
    await finishLegatusChange(id, second.token, { phase: "accepted" });
    expect(readLegatusChange(id)).toMatchObject({ phase: "accepted" });
  });

  test("a Legatus that acts for one member lists only what was done under that binding", async () => {
    const live = legatusGrant(() => ({ conversationId: LEGATUS }), reason)!, workspace = JSON.stringify([{ workspaceId: "team-a", memberId: "member-a" }, null]);
    const id = legatusChangeId(LEGATUS, "conversation_action", key());
    await beginLegatusChange({ ...live, designation: { ...live.designation, workspace }, assert: () => {} },
      { id, tool: "conversation_action", action: "resume", projects: [project], subject: { kind: "agent", id: WORKER }, requestDigest: "digest" });
    expect(listLegatusChanges({ workspace }).changes.map(change => change.id)).toEqual([id]);
    await finishLegatusChange(id, null, { phase: "refused" });
  });

  test("two undos of one change run its writer once, and a failed one can be tried again", async () => {
    const legatus = rig(), value = mergeOnReviewSetting(project).enabled;
    await legatus.call("manage_settings", { clientRequestId: key(), action: "set", area: "project", project, values: { mergeOnReview: !value }, managementReason: reason });
    const { id } = latest(), ran: string[] = [];
    await expect(undoLegatusChange(id, { kind: "operator" }, async () => { throw new Error("the store is busy"); })).rejects.toMatchObject({ code: "failed" });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const first = undoLegatusChange(id, { kind: "operator" }, async step => { ran.push(step.route); await held; });
    while (!ran.length) await Bun.sleep(1);
    await expect(undoLegatusChange(id, { kind: "operator" }, async step => { ran.push(step.route); })).rejects.toMatchObject({ code: "running" });
    release();
    expect((await first).undone).toMatchObject({ by: { kind: "operator" } });
    await expect(undoLegatusChange(id, { kind: "operator" }, async step => { ran.push(step.route); })).rejects.toMatchObject({ code: "already_undone" });
    expect(ran).toEqual(["/api/projects/settings"]);
  });
});

describe("settings, limits and accounts", () => {
  test("a project setting and an installation setting change, are recorded, and return", async () => {
    const legatus = rig(), was = mergeOnReviewSetting(project).enabled;
    const set = await legatus.call("manage_settings", { clientRequestId: key(), action: "set", area: "project", project, values: { mergeOnReview: !was }, managementReason: reason });
    expect(set).toMatchObject({ ok: true, before: { mergeOnReview: was }, after: { mergeOnReview: !was }, legatusChange: { undo: "ready" } });
    expect(mergeOnReviewSetting(project).enabled).toBe(!was);
    const change = latest();
    expect(change).toMatchObject({ project, before: { mergeOnReview: was }, after: { mergeOnReview: !was }, reason });
    expect(await legatus.call("legatus_changes", { clientRequestId: key(), action: "undo", changeId: change.id, managementReason: "Back." })).toMatchObject({ ok: true });
    expect(mergeOnReviewSetting(project).enabled).toBe(was);

    expect(await legatus.call("manage_settings", { clientRequestId: key(), action: "set", area: "installation", values: { diskCleaner: false }, managementReason: reason })).toMatchObject({ ok: true });
    expect(readOperatorSettings().diskCleaner?.value).toBe(false);
    expect(await legatus.call("legatus_changes", { clientRequestId: key(), action: "undo", changeId: latest().id, managementReason: "Back." })).toMatchObject({ ok: true });
    expect(readOperatorSettings().diskCleaner?.value).toBe(true);
  });

  test("a key outside the area is refused before anything is sent; Legatus's own switch is not a setting it holds", async () => {
    const sent = fixture.requests.length;
    expect(await rig().call("manage_settings", { clientRequestId: key(), action: "set", area: "installation", values: { legatusEnabled: false }, managementReason: reason }))
      .toMatchObject({ ok: false, code: "invalid_request", retryable: false });
    expect(fixture.requests).toHaveLength(sent);
    expect(latest()).toMatchObject({ phase: "refused", before: null, after: null });
  });

  test("a project's worker limit changes and returns", async () => {
    const legatus = rig();
    const set = await legatus.call("role_presets", { clientRequestId: key(), workerLimit: { project, value: 7, reason: "A big batch" }, managementReason: reason });
    expect(set).toMatchObject({ ok: true });
    expect(projectWorkerLimit(project)?.value).toBe(7);
    expect(latest()).toMatchObject({ subject: { kind: "worker-limit", project }, before: { value: null }, after: { value: 7 } });
    expect(await legatus.call("legatus_changes", { clientRequestId: key(), action: "undo", changeId: latest().id, managementReason: "Batch is done." })).toMatchObject({ ok: true });
    expect(projectWorkerLimit(project)?.value ?? null).toBeNull();
  });

  test("an account leaves use, may spend its credits, and both return", async () => {
    const account = createManagedCodexAccount("Account A"), legatus = rig();
    const act = (args: Record<string, unknown>) => legatus.call("manage_accounts", { clientRequestId: key(), engine: "codex", accountId: account.id, managementReason: reason, ...args });
    const undo = () => legatus.call("legatus_changes", { clientRequestId: key(), action: "undo", changeId: latest().id, managementReason: "Back." });
    const credits = () => listCodexAccounts().find(row => row.id === account.id)!.spendCredits === true;
    expect(await act({ action: "remove-from-use" })).toMatchObject({ ok: true, before: { inUse: true }, after: { inUse: false } });
    expect(inactiveAccountIds("codex").has(account.id)).toBe(true);
    expect(await undo()).toMatchObject({ ok: true });
    expect(inactiveAccountIds("codex").has(account.id)).toBe(false);
    expect(await act({ action: "spend-credits", enabled: true })).toMatchObject({ ok: true });
    expect(credits()).toBe(true);
    expect(latest()).toMatchObject({ before: { spendCredits: false }, after: { spendCredits: true } });
    expect(await undo()).toMatchObject({ ok: true });
    expect(credits()).toBe(false);
    const list = await legatus.call("manage_accounts", { clientRequestId: key(), action: "list" }) as unknown as { ok: boolean; codex: { accounts: { accountId: string }[] } };
    expect(list.codex.accounts.map(row => row.accountId)).toContain(account.id);
  });
});
