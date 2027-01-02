import { withTaskDue } from "@/lib/tasks/taskDue.fixture";
import { fixtureBoardReads } from "./boardReads.fixture";
import { expect, test } from "bun:test";
import { CompanionBoardReads, READ_TOOL_NAMES } from "./boardReads";

test("agent_fleet speaks compact counts for its project and fences targeted detail", async () => {
  const calls: unknown[] = [];
  const reads = new CompanionBoardReads({
    call: async (name, args) => { calls.push({name,args}); return { observedAt: "now", scope: {project:args.project},
      agents: {live:20,running:12,limitWait:5,stalled:1}, byEngine: {claude:[12,5],codex:[8,7]} }; },
    resolveProject: (current, requested) => { if (!current || requested && requested !== current) throw new Error("PROJECT_REFUSED"); return current; },
    projectFor: async () => "project-two", recipient: () => null,
    review: () => { throw new Error("unused"); }, frame: async () => { throw new Error("unused"); },
  });
  const result = await reads.call("project-one", "agent_fleet", {});
  expect(result.speech).toContain("20 live agents, 12 running");
  expect(result.speech).toContain("claude: 5 running");
  expect(result.speech).toContain("5 waiting for an account limit");
  expect(calls).toEqual([{name:"agent_fleet",args:{project:"project-one",limit:10,compact:true,includeHints:false}}]);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(4000);
  await expect(reads.call("project-one", "agent_fleet", {project:"project-two"})).rejects.toThrow("PROJECT_REFUSED");
  await expect(reads.call("project-one", "agent_fleet", {pipelineId:"pipeline-two"})).rejects.toThrow("PROJECT_REFUSED");
  await expect(reads.call("project-one", "agent_fleet", {conversationId:"conversation_two"})).rejects.toThrow("PROJECT_REFUSED");
  expect(calls).toHaveLength(1);
});

test("a card moved after the ownership check yields the same hint as a missing card", async () => {
  let calls = 0;
  const reads = new CompanionBoardReads({
    resolveProject: () => "fixture", recipient: () => null,
    projectFor: async (_, id) => id === "missing" ? null : id === "foreign" ? "other" : "fixture",
    call: async () => { calls++; return { task: { id: "moving", project: "other", text: "Private title" } }; },
    review: () => { throw new Error("unused"); }, frame: async () => { throw new Error("unused"); },
  });
  const read = (taskId: string) => reads.call("fixture", "get_task", { taskId });
  const miss = await read("missing");
  expect(miss).toMatchObject({ status: "refused", code: "TASK_NOT_FOUND" });
  expect(await read("foreign")).toEqual(miss);
  expect(calls).toBe(0);
  expect(await read("moving")).toEqual(miss);
  expect(calls).toBe(1);
});

test("active credentials are masked before a speech projection can cut their fragments", async () => {
  const key = `fixture-private-${"Q7vLm2Xr9TbW4nZc8KpY3dHs6FgJ1aE5".repeat(5)}`;
  const pieces = key.match(/.{1,6}/g)!.join(" ");
  const reads = new CompanionBoardReads({ call: async () => ({ total: 1, tasks: [{ id: "task-a", text: `Safe task ${pieces} ready`, status: "inbox" }] }),
    projectFor: async () => "fixture", resolveProject: () => "fixture", recipient: () => null,
    prototypeTasks: () => [], review: () => { throw new Error("unused"); }, frame: async () => { throw new Error("unused"); } });
  const result = await reads.read("fixture", "list_tasks", reads.normalize("fixture", "list_tasks", { openOnly: true }), [key]);
  expect(result).toMatchObject({ total: 1, shown: 1, rows: [{ title: "Safe task [redacted] ready", state: "inbox" }] });
  expect(result.speech).toBe("1 tasks. Safe task [redacted] ready: inbox");
});

test("task speech keeps partial counts and the continuation from the board", async () => {
  const reads = new CompanionBoardReads({ call: async () => ({ partial: true, omissions: ["total", "remainingCount", "omittedCount"],
    count: 1, hasMore: true, nextCursor: "fixture-continuation", tasks: [{ id: "task-a", text: "Review export", status: "inbox" }] }),
    projectFor: async () => "fixture", resolveProject: () => "fixture", recipient: () => null,
    review: () => { throw new Error("unused"); }, frame: async () => { throw new Error("unused"); } });
  expect(await reads.call("fixture", "list_tasks", {})).toEqual({
    shown: 1, more: true, nextCursor: "fixture-continuation", partial: true, omissions: ["total", "remainingCount", "omittedCount"],
    rows: [{ handle: "task-a", title: "Review export", state: "inbox" }],
    speech: "Showing 1 task. Total deferred. Review export: inbox", truncated: true,
  });
});

test("task speech preserves an exhausted page with an unknown board total", async () => {
  const reads = new CompanionBoardReads({ call: async () => ({ count: 0, tasks: [], remainingCount: 0, hasMore: false,
    nextCursor: null, omissions: ["total", "omittedCount"] }),
    projectFor: async () => "fixture", resolveProject: () => "fixture", recipient: () => null,
    review: () => { throw new Error("unused"); }, frame: async () => { throw new Error("unused"); } });
  expect(await reads.call("fixture", "list_tasks", {})).toEqual({
    shown: 0, more: 0, nextCursor: null, omissions: ["total", "omittedCount"], rows: [],
    speech: "Showing 0 tasks. Total deferred.", truncated: false,
  });
});

test("every speech read tool stays on its board, bounds output, and refuses the rest of MCP", async () => {
  const title = "A".repeat(20_000);
  const reads = fixtureBoardReads({
    tasks: () => [{ id: "task-a", project: "project-a", text: title, status: "blocked", note: { text: title }, hold: { note: title }, steps: [{ text: title, state: "open" }] },
      { id: "task-b", project: "project-b", text: "Foreign work", status: "done" }],
    pipelines: () => [{ id: "pipeline-a", project: "project-a", task: title, state: "running", stages: [{ id: "build", kind: "run" }], runs: [] }],
    activity: async () => [{ conversationId: "conversation_a", project: "project-a", title, lifecycle: "working" },
      { conversationId: "conversation_b", project: "project-b", title: "Foreign agent", lifecycle: "working" }],
    messages: async () => [{ role: "assistant", text: title }, { role: "assistant", text: "Finished the check" }],
  });
  for (const name of READ_TOOL_NAMES.slice(0,6)) {
    const result = await reads.call("project-a", name, { ...(name === "get_task" ? { taskId: "task-a" } : {}),
      ...(name === "get_pipeline" ? { pipelineId: "pipeline-a" } : {}), ...(name === "conversation_messages" ? { conversationId: "conversation_a" } : {}) });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(8_000);
    expect(JSON.stringify(result)).not.toContain("Foreign");
  }
  await expect(reads.call("project-a", "create_task", withTaskDue({}))).rejects.toThrow("TOOL_NOT_ALLOWED");
  await expect(reads.call("project-a", "list_tasks", { project: "project-b" })).rejects.toThrow("PROJECT_REFUSED");
  expect(await reads.call("project-a", "get_task", { taskId: "task-b" })).toEqual(await reads.call("project-a", "get_task", { taskId: "missing-card" }));
  await expect(reads.call("project-a", "conversation_messages", { conversationId: "conversation_b" })).rejects.toThrow("PROJECT_REFUSED");
});

test("no read field carries a machine path to the model, the card or speech, and what is useful stays", async () => {
  // Built from parts: a path of this shape never stands in the source.
  const home = ["", "home", "fixture-operator"].join("/");
  const paths = [`${home}/.config/delegatus/state/tasks.json`, `${home}/.claude/projects/-fixture/session.jsonl`, "~/Projects/fixture-wt/handoff",
    ["", "tmp", "fixture-worktree", "src"].join("/"), `file://${home}/notes.md`, ["C:", "Users", "fixture", "notes"].join("\\"),
    // A root file and a drive file are machine paths too.
    ["", "secret.txt"].join("/"), ["C:", "private.txt"].join("\\")];
  const text = (label: string) => `${label} see ${paths.join(" and ")} then src/lib/x.ts and https://example.test/a/b`;
  const reads = fixtureBoardReads({
    tasks: () => [{ id: "task-a", project: "project-a", text: text("Title"), status: "blocked", note: { text: text("Note") }, hold: { note: text("Hold") }, steps: [{ text: text("Step"), state: "open" }] }],
    pipelines: () => [{ id: "pipeline-a", project: "project-a", task: text("Pipeline"), state: "running", stages: [{ id: "build", kind: "run" }], runs: [] }],
    activity: async () => [{ conversationId: "conversation_a", project: "project-a", title: text("Agent"), lifecycle: "working" }],
    messages: async () => [{ role: "assistant", text: text("Message") }],
  });
  const labels: Record<string, string> = { list_tasks: "Title", get_task: "Note", list_pipelines: "Pipeline", get_pipeline: "Pipeline", agent_activity: "Agent", conversation_messages: "Message" };
  for (const name of READ_TOOL_NAMES.slice(0,6)) {
    const result = JSON.stringify(await reads.call("project-a", name, { ...(name === "get_task" ? { taskId: "task-a" } : {}),
      ...(name === "get_pipeline" ? { pipelineId: "pipeline-a" } : {}), ...(name === "conversation_messages" ? { conversationId: "conversation_a" } : {}) }));
    for (const leak of ["fixture-operator", "fixture-wt", "fixture-worktree", ".config", ".claude", "Users", "/home", "file:", "secret.txt", "private.txt"]) expect([name, leak, result.includes(leak)]).toEqual([name, leak, false]);
    expect(result).toContain(`${labels[name]} see [path]`);
  }
  const task = await reads.call("project-a", "get_task", { taskId: "task-a" });
  expect(task.item).toMatchObject({ hold: expect.stringContaining("Hold see [path]"), steps: [{ text: expect.stringContaining("Step see [path]") }] });
  expect(task.speech).toContain("src/lib/x.ts");
  expect(task.speech).toContain("https://example.test/a/b");
  expect(await reads.call("project-b", "get_task", { taskId: "task-a" })).toEqual(await reads.call("project-b", "get_task", { taskId: "missing-card" }));
});

test("an absolute path whose first segment is a number is a machine path in every read", async () => {
  const numeric = [["", "12345", "private.txt"].join("/"), ["", "12345"].join("/"), ["", "2026", "10", "notes"].join("/"), ["", "0"].join("/")];
  const text = (label: string) => `${label} read ${numeric.join(" then ")} done, and/or 1/2 of 10/06/2026, 3 / 4, https://example.test/123/456 and src/lib/7/x.ts`;
  const reads = fixtureBoardReads({
    tasks: () => [{ id: "task-a", project: "project-a", text: text("Title"), status: "blocked", note: { text: text("Note") }, hold: { note: text("Hold") }, steps: [{ text: text("Step"), state: "open" }] }],
    pipelines: () => [{ id: "pipeline-a", project: "project-a", task: text("Pipeline"), state: "running", stages: [{ id: "build", kind: "run" }], runs: [] }],
    activity: async () => [{ conversationId: "conversation_a", project: "project-a", title: text("Agent"), lifecycle: "working" }],
    messages: async () => [{ role: "assistant", text: text("Message") }],
  });
  for (const name of READ_TOOL_NAMES.slice(0,6)) {
    const result = JSON.stringify(await reads.call("project-a", name, { ...(name === "get_task" ? { taskId: "task-a" } : {}),
      ...(name === "get_pipeline" ? { pipelineId: "pipeline-a" } : {}), ...(name === "conversation_messages" ? { conversationId: "conversation_a" } : {}) }));
    for (const leak of ["12345", "private.txt", "notes", "/0 "]) expect([name, leak, result.includes(leak)]).toEqual([name, leak, false]);
    expect(result).toContain("read [path] then [path] then [path] then [path] done, and/or 1/2 of 10/06/2026, 3 / 4");
    if(!name.includes("pipeline")) expect(result).toContain("https://example.test/123/456 and src/lib/7/x.ts");
  }
  const task = await reads.call("project-a", "get_task", { taskId: "task-a" });
  expect(task.item).toMatchObject({ note: expect.stringContaining("Note read [path] then"), hold: expect.stringContaining("Hold read [path] then") });
  expect(task.speech).not.toContain("12345");
});

test("the hands-free brief preserves quoted and hyphenated title words without reading identifiers", async () => {
  const { speakBrief } = await import("./handsFree/brief");
  for (const [locale, title, expected] of [
    ["en", "Turn off auto-merge for hot-fix lanes", "Turn off auto-merge for hot-fix lanes"],
    ["uk", 'Вибрати "веб-застосунок" чи бот-помічник', "Вибрати веб-застосунок чи бот-помічник"],
    ["en", "Hands-free voice: choose the 'badge'", "Hands-free voice choose the badge"],
  ] as const) {
    const raw = '#2800 task_private pipeline-123 8aeea34 "deadbeef" rev-deadbeef @handle src/file ' + title;
    const facts = { titles: [raw, raw], landed: 1, failed: 2, shipped: 3, lanes: 4 };
    const first = speakBrief(facts, [], locale);
    const more = speakBrief(facts, [], locale, [], first.nextCursor);
    expect(first.speech).toContain(` — ${expected},`);
    expect(more.speech).toBe(expected);
    for (const answer of [first, more]) expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(500);
  }
});

test("the brief follows the panel, bounds title words and counts only recent project outcomes", async () => {
  const { briefFacts, speakBrief } = await import("./handsFree/brief");
  const { prototypeTask } = await import("./prototypeRead.fixture");
  const now = Date.UTC(2026, 10, 4, 12);
  const at = new Date(now).toISOString();
  const task = prototypeTask();
  task.text = "Review layout #2800 task_private 8aeea34";
  const landed = { key: "merged", kind: "pr", project: "fixture", at, createdAt: at, title: "", look: "technical",
    icon: null, frame: null, frameCheckedAt: null, acknowledgedAt: null, acknowledgedBy: null, refs: {} } as const;
  const facts = briefFacts("fixture", now - 60_000, now, {
    files: [], pipelines: [], tasks: [task],
    secretRequestNotices: ["other", "fixture"].map(project => ({ id: project, project, createdAt: now, expiresAt: now + 60_000, target: "hidden" })),
  }, [landed, { ...landed, project: "other" }, { ...landed, at: new Date(now - 60_000).toISOString() },
    { ...landed, kind: "deploy", project: null, look: "incident", refs: { phase: "failed" } },
    { ...landed, kind: "deploy", project: null, look: "deploy", refs: { phase: "succeeded" } }]);
  expect(facts).toMatchObject({ landed: 1, failed: 1, shipped: 1 });
  expect(facts.titles).toHaveLength(2);
  const answer = speakBrief(facts, [2, 15, 8], "en");
  expect(answer.speech).toContain("requests waiting: 3, oldest 15 min");
  expect(answer.nextCursor).toBe(1);
  const more = speakBrief(facts, [], "en", [], answer.nextCursor);
  expect([answer.speech, more.speech].join(" ")).toContain("Review layout");
  expect([answer.speech, more.speech].join(" ")).toContain("Secret request");
  expect(JSON.stringify([answer, more])).not.toMatch(/hidden|2800|private|8aeea34/);
});

test("directory pages seek by folded label and handle across inserts, deletes and view changes", async () => {
  const { projectHandle } = await import("./projectNames");
  const projects = Array.from({ length: 64 }, (_, i) => ({ project: "key-" + i, displayName: "Board " + String(i).padStart(2, "0"),
    liveSeat: i % 2 === 0, openTaskCount: i }));
  const reads = new CompanionBoardReads({
    projects: () => projects, recipient: () => null, resolveProject: () => "unused",
    call: async () => ({}), projectFor: async () => null, review: () => { throw Error(); }, frame: async () => { throw Error(); },
  });
  const expected = projects.map(row => projectHandle(row.project));
  const page = (cursor: unknown, all = true) => reads.call("key-63", "list_projects", { all, cursor });
  const first = await page(null);
  expect(first).toMatchObject({ more: true, total: 64 });
  expect(first.next_cursor).toBeString();
  const handles = (result: typeof first) => (result.rows as { handle: string }[]).map(row => row.handle);
  const seen = handles(first);
  expect(seen).toEqual(expected.slice(0, seen.length));
  const cursor = first.next_cursor!;
  for (const bad of ["", "wrong", cursor + "x"]) await expect(page(bad)).rejects.toThrow("INVALID_CURSOR");
  await expect(page(cursor, false)).rejects.toThrow("INVALID_CURSOR");
  const removed = projects.splice(seen.length - 1, 1)[0];
  const second = await page(cursor);
  expect(handles(second)[0]).toBe(expected[seen.length]);
  projects.push(removed, { ...removed, project: "insert", displayName: "A new board" });
  expect(handles(await page(cursor))).toEqual(handles(second));
  seen.push(...handles(second));
  let last = second;
  while (last.more && seen.length <= expected.length) {
    last = await page(last.next_cursor);
    seen.push(...handles(last));
  }
  expect(seen).toEqual(expected);
  expect(last).toMatchObject({ more: false, next_cursor: null, truncated: false });
  projects.forEach((row, i) => { row.displayName = i % 2 ? "Twin" : "twin"; row.liveSeat = false; });
  const twins: string[] = [];
  let next: string | null | undefined;
  do {
    const result = await page(next);
    twins.push(...handles(result));
    next = result.next_cursor;
  } while (next && twins.length <= projects.length);
  expect(twins).toEqual(projects.map(row => projectHandle(row.project)).sort());
});

test("foreign reads check seat ownership before handle lookup and after each await", async () => {
  const calls: string[] = [];
  let seat = "seat-a", rotateAt = "";
  const record = (at: string) => { calls.push(at); if (rotateAt === at) seat = "seat-b"; };
  const reads = new CompanionBoardReads({
    resolveProject: (current, requested) => requested ?? current!, recipient: () => seat,
    projectFor: async () => { record("lookup"); return "away"; },
    call: async () => { record("read"); return { records: [{ text: "Seat reply" }], nextCursor: "older" }; },
    seatMessages: async () => { record("messages"); return { speech: "Summary", shown: 0, more: true, before: "older", truncated: true }; },
    seatActions: async () => { record("actions"); return { speech: "Summary", before: "older", truncated: true }; },
    review: () => { throw Error(); }, frame: async () => { throw Error(); },
  });
  const foreign = (name: string, args = {}) => reads.call("home", name, { project: "away", ...args });
  await expect(foreign("agent_activity")).rejects.toThrow("ORCHESTRATOR_ONLY");
  await expect(foreign("search_transcripts", { query: "board" })).rejects.toThrow("ORCHESTRATOR_ONLY");
  await expect(foreign("conversation_messages", { conversationId: "worker" })).rejects.toThrow("ORCHESTRATOR_ONLY");
  expect(calls).toEqual([]);
  const generic = (cursor?: string | null) => foreign("conversation_messages", { conversationId: seat, cursor });
  const first = await generic();
  expect(first.rows).toMatchObject([{ excerpt: "Seat reply" }]);
  expect((await generic(first.nextCursor)).rows).toEqual(first.rows);
  seat = "seat-b";
  calls.length = 0;
  await expect(generic(first.nextCursor)).rejects.toThrow("INVALID_CURSOR");
  expect(calls).toEqual([]);
  for (const step of ["lookup", "read", "messages", "actions"]) {
    seat = "seat-a"; rotateAt = step; calls.length = 0;
    await expect(step === "messages" || step === "actions" ? foreign("orchestrator_" + step) : generic()).rejects.toThrow("STALE_SEAT");
    expect(calls).toEqual(step === "read" ? ["lookup", "read"] : [step]);
  }
});
