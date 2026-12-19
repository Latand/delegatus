import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Establish every state root before importing production modules: the real handler runs over an isolated state directory.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "work-time-route-"));
const previous = new Map<string, string | undefined>();
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "TMPDIR"]) {
  previous.set(key, process.env[key]);
  const dir = path.join(sandbox, key);
  fs.mkdirSync(dir, { recursive: true });
  process.env[key] = dir;
}
const { NextRequest } = await import("next/server");
const { GET } = await import("./route");
const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { claudeProjectRoots } = await import("@/lib/accounts/claude");
const scanCache = await import("@/lib/scanner/scanCache");
const { FileScanIncompleteError } = await import("@/lib/scanner/incompleteScan");
const { saveTasks } = await import("@/lib/tasks/store");

const registry = new AgentRegistry(path.join(sandbox, "agent-registry.json"));
setAgentRegistryForTests(registry);
afterAll(() => {
  setAgentRegistryForTests(null);
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 21, 9, 0) + minutes * 60_000).toISOString();
const ms = (minutes: number) => Date.parse(at(minutes));
const user = (minutes: number) => JSON.stringify({ type: "user", timestamp: at(minutes), message: { role: "user", content: "go" } });
const done = (minutes: number) => JSON.stringify({ type: "assistant", timestamp: at(minutes), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } });

const root = claudeProjectRoots()[0]!;
fs.mkdirSync(path.join(root, "project"), { recursive: true });
function transcript(name: string, lines: string[]): string {
  const file = path.join(root, "project", name);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}
const conversation = (file: string) => registry.ensureConversation("claude", file, null).id;

function ask(query: URLSearchParams | string, headers: Record<string, string> = {}) {
  return GET(new NextRequest(`http://127.0.0.1/api/board/work-time?${query}`, { headers: { host: "127.0.0.1", ...headers } }));
}
const conversations = (...ids: string[]) => new URLSearchParams(ids.map(id => ["conversationId", id]));
type Body = { work: Record<string, { windows: Array<[number, number | null]>; lastRecordAt: number | null; complete: boolean } | null>; tasks: Record<string, { firstStartedAtMs: number | null } | null> };

test("a transcript outside the scan window answers its turn windows, and the route never calls the scan: one that never resolves and one that fails the way production did", async () => {
  const file = transcript("a.jsonl", [user(0), done(20), user(600), done(610)]);
  const id = conversation(file);
  for (const behaviour of ["never resolves", "FileScanIncompleteError"] as const) {
    const completed = spyOn(scanCache, "completedFileScan").mockImplementation(() => behaviour === "never resolves"
      ? new Promise(() => {}) : Promise.reject(new FileScanIncompleteError()));
    try {
      const response = await ask(conversations(id));
      expect(response.status).toBe(200);
      const body = await response.json() as Body;
      expect(body.work[id]).toEqual({ windows: [[ms(0), ms(20)], [ms(600), ms(610)]], lastRecordAt: ms(610), complete: true });
      expect(completed).not.toHaveBeenCalled();
    } finally { completed.mockRestore(); }
  }
});

test("an identity the registry does not know, and a transcript path no root contains, answer null; a transcript that cannot be read answers unread for itself alone", async () => {
  const fine = transcript("fine.jsonl", [user(0), done(5)]);
  const unreadable = path.join(root, "project", "broken.jsonl");
  fs.mkdirSync(unreadable);
  const outside = path.join(sandbox, "stray.jsonl");
  fs.writeFileSync(outside, [user(0), done(5)].join("\n") + "\n");
  registry.ensureConversation("claude", outside, null);
  const link = path.join(root, "project", "link.jsonl");
  fs.symlinkSync(outside, link);
  const ids = [conversation(fine), conversation(unreadable), "conversation_not_there", outside, link];
  const response = await ask(conversations(...ids));
  expect(response.status).toBe(200);
  const body = await response.json() as Body;
  expect(body.work[ids[0]!]?.complete).toBe(true);
  expect(body.work[ids[1]!]?.complete).toBe(false);
  expect(body.work["conversation_not_there"]).toBeNull();
  expect(body.work[outside]).toBeNull();
  expect(body.work[link]).toBeNull();
});

test("no identity is a 400, and so is one past the cap of 32 conversations or 32 tasks", async () => {
  expect((await ask("")).status).toBe(400);
  expect((await ask(conversations(...Array.from({ length: 33 }, (_, index) => `conversation_${index}`)))).status).toBe(400);
  expect((await ask(new URLSearchParams(Array.from({ length: 33 }, (_, index) => ["taskId", `task-${index}`])))).status).toBe(400);
  expect((await ask(conversations(...Array.from({ length: 32 }, (_, index) => `conversation_${index}`)))).status).toBe(200);
});

test("taskId answers a task's first start from its assignments when no lane records one, null for an unknown task, and null firstStartedAtMs for a task with neither", async () => {
  const base = { project: "fixture", text: "t", status: "assigned", placement: "unplaced", createdAt: at(0), updatedAt: at(0), revision: `task-v1:00000000-0000-4000-8000-${String(1).padStart(12, "0")}` };
  const assignment = (when: string) => ({ path: null, panePid: null, state: "delivered", error: null, at: when });
  saveTasks([
    { ...base, id: "with-assignments", assignments: [assignment(at(90)), assignment(at(30))] },
    { ...base, id: "without", assignments: [] },
  ] as never);
  const response = await ask(new URLSearchParams([["taskId", "with-assignments"], ["taskId", "without"], ["taskId", "nobody"]]));
  expect(response.status).toBe(200);
  const body = await response.json() as Body;
  expect(body.tasks).toEqual({ "with-assignments": { firstStartedAtMs: ms(30) }, without: { firstStartedAtMs: null }, nobody: null });
  expect(body.work).toEqual({});
});

test("a member whose workspace does not hold the conversation is refused by the gate, and the owner is not", async () => {
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { mintSession } = await import("@/lib/team/sessions");
  const { createWorkspace } = await import("@/lib/team/workspaces");
  const now = Date.now();
  const ownerId = "m_cccccccccccccccccccccccccccccccc", memberId = "m_dddddddddddddddddddddddddddddddd";
  const team = teamStore();
  team.insertMember({ id: ownerId, name: "Owner", role: "owner", status: "active", color: "amber", telegram: null, createdAt: new Date(now - 60_000).toISOString(), createdBy: "claim", revokedAt: null });
  team.insertMember({ id: memberId, name: "Member", role: "member", status: "active", color: "violet", telegram: null, createdAt: new Date(now - 60_000).toISOString(), createdBy: "join", revokedAt: null });
  resetTeamStoreForTests();
  const workspaceId = `w_${"e".repeat(32)}`;
  createWorkspace(teamStore(), teamStore().member(ownerId)!, { id: workspaceId, name: "Fixture", projects: ["project-a"] });
  teamStore().putWorkspaceMember(workspaceId, memberId, "member", ownerId, new Date(now).toISOString());
  const cookie = (id: string) => `llv_member=${mintSession(teamStore(), id, "claim", { surface: "desktop", browser: "chrome" }, now).value}`;
  const file = transcript("scoped.jsonl", [user(0), done(5)]);
  const id = conversation(file);
  const member = await ask(conversations(id), { cookie: cookie(memberId) });
  expect(member.status).toBe(403);
  expect(await member.text()).not.toContain(String(ms(0)));
  const owner = await ask(conversations(id), { cookie: cookie(ownerId) });
  expect(owner.status).toBe(200);
  expect(((await owner.json()) as Body).work[id]?.complete).toBe(true);
});
