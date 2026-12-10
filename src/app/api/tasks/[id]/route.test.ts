import { afterAll, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NextRequest } from "next/server";

import type { BoardTask } from "@/lib/tasks/types";

const previousStateDir = process.env.LLV_STATE_DIR;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-task-item-route-"));
process.env.LLV_STATE_DIR = sandbox;

const { PATCH } = await import("./route");
const { loadTasks, saveTasks } = await import("@/lib/tasks/store");
const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
const { mintSession, MEMBER_COOKIE } = await import("@/lib/team/sessions");
const { createWorkspace } = await import("@/lib/team/workspaces");

afterAll(() => {
  resetTeamStoreForTests();
  setSystemTime();
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const created = "2026-12-01T00:00:00.000Z";
const moved = "2026-12-09T10:00:00.000Z";
const row = (id: string, overrides: Partial<BoardTask> = {}): BoardTask => ({
  id, project: "request-fixture", status: "inbox", text: `Ask ${id}`, placement: "unplaced", assignments: [],
  createdAt: created, updatedAt: created, ...overrides,
});

async function move(id: string, status: string, headers: Record<string, string> = {}) {
  const response = await PATCH(new NextRequest(`http://localhost/api/tasks/${id}`, {
    method: "PATCH", headers: { "content-type": "application/json", host: "localhost", ...headers },
    body: JSON.stringify({ status }),
  }), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(200);
  return (await response.json()).task as BoardTask;
}

test("the owner's move from Inbox to Assigned stamps an unmarked task, a member's does not", async () => {
  setSystemTime(new Date(moved));
  const mark = { askedAt: created, via: "legatus" as const, quote: "Do it", markedBy: { kind: "operator" as const }, markedAt: created };
  saveTasks([row("solo"), row("marked", { operatorRequest: mark }), row("held", { status: "blocked" }), row("by-owner"), row("by-member")]);

  const solo = await move("solo", "assigned");
  expect(solo.operatorRequest).toEqual({ askedAt: moved, via: "board", quote: null, markedBy: { kind: "server" }, markedAt: moved });
  expect(loadTasks().find(task => task.id === "solo")?.operatorRequest).toEqual(solo.operatorRequest);
  /* The answer the board merges leaves the words out; the stored row keeps them. */
  expect((await move("marked", "assigned")).operatorRequest).toEqual({ ...mark, quote: null });
  expect(loadTasks().find(task => task.id === "marked")?.operatorRequest).toEqual(mark);
  expect((await move("held", "assigned")).operatorRequest).toBeUndefined();

  const team = teamStore();
  const ownerId = `m_${"a".repeat(32)}`, memberId = `m_${"b".repeat(32)}`;
  const cookies = new Map<string, string>();
  for (const [id, role] of [[ownerId, "owner"], [memberId, "member"]] as const) {
    team.insertMember({ id, role, name: role, status: "active", color: "teal", telegram: null, createdAt: moved, createdBy: "claim", revokedAt: null });
    cookies.set(id, `${MEMBER_COOKIE}=${mintSession(team, id, "claim", { surface: "desktop", browser: "chrome" }, Date.parse(moved)).value}`);
  }
  const workspaceId = `w_${"f".repeat(32)}`;
  createWorkspace(team, team.owner()!, { id: workspaceId, name: "Request fixture", projects: ["request-fixture"] });
  team.putWorkspaceMember(workspaceId, memberId, "member", ownerId, moved);

  expect((await move("by-member", "assigned", { cookie: cookies.get(memberId)! })).operatorRequest).toBeUndefined();
  expect((await move("by-owner", "assigned", { cookie: cookies.get(ownerId)! })).operatorRequest).toMatchObject({ via: "board", askedAt: moved });
});
