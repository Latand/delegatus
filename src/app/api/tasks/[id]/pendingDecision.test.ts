import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { operatorRound, waitingTask } from "@/lib/tasks/pendingDecision.fixture";

/* The board and phone save High through this route. What the server believes
   about the caller decides, never what the body says. */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "task-pending-route-"));
const previous = new Map<string, string | undefined>();
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "TMPDIR"]) {
  previous.set(key, process.env[key]);
  process.env[key] = path.join(sandbox, key);
  fs.mkdirSync(process.env[key]!, { recursive: true });
}

const { NextRequest } = await import("next/server");
const { DELETE, PATCH } = await import("./route");
const { soloBrowserSession } = await import("@/lib/agent/operatorSession");
const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/spawnPolicy");
const tasks = await import("@/lib/tasks/store");
const { operatorDecisionPending } = await import("@/lib/tasks/pendingDecision");
const team = await import("@/lib/team/store");

const ID = "task-waiting";
const context = { params: Promise.resolve({ id: ID }) };
const stored = () => tasks.loadTasks()[0];
const headers = (extra: Record<string, string>) => ({ host: "localhost", "sec-fetch-site": "same-origin", "content-type": "application/json", ...extra });
const patch = (body: object, extra: Record<string, string>) =>
  PATCH(new NextRequest(`http://localhost/api/tasks/${ID}`, { method: "PATCH", headers: headers(extra), body: JSON.stringify(body) }), context);
const remove = (extra: Record<string, string>) =>
  DELETE(new NextRequest(`http://localhost/api/tasks/${ID}`, { method: "DELETE", headers: headers(extra) }), context);
const solo = () => ({ cookie: `llv_operator=${soloBrowserSession()}` });

beforeEach(() => { tasks.saveTasks([waitingTask()]); });
afterAll(() => {
  team.resetTeamStoreForTests();
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

test("the solo operator's High ends the wait in one save", async () => {
  const response = await patch({ priority: "high" }, solo());
  expect(response.status).toBe(200);
  expect((await response.json()).task.prototypeReview?.operatorOnly).toBeUndefined();
  expect(stored()).toMatchObject({ priority: "high", status: "inbox", prototypeReviews: [{ release: { cause: "operator-urgency" } }] });
  expect(stored()!.hold).toBeUndefined();
});

test.each([["no session", "none"], ["an agent's capability beside a session", "capability"]] as const)("%s cannot end the wait, close or delete the task", async (_name, kind) => {
  const extra: Record<string, string> = kind === "capability" ? { ...solo(), [VIEWER_SPAWN_CAPABILITY_HEADER]: "c".repeat(43) } : {};
  await patch({ priority: "high" }, extra);
  expect(operatorDecisionPending(stored())).toBe(true);
  for (const response of [await patch({ status: "done" }, extra), await patch({ status: "inbox" }, extra), await remove(extra)]) {
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("OPERATOR_DECISION_PENDING");
  }
  expect(stored()).toMatchObject({ status: "blocked", hold: { ref: operatorRound().id } });
  expect(operatorDecisionPending(stored())).toBe(true);
});

test("the operator closes or deletes the task as before", async () => {
  expect((await patch({ status: "done" }, solo())).status).toBe(200);
  expect(stored()).toMatchObject({ status: "done", prototypeReviews: [{ release: { cause: "operator-withdrawal" } }] });
  tasks.saveTasks([waitingTask()]);
  expect((await remove(solo())).status).toBe(200);
  expect(tasks.loadTasks()).toEqual([]);
});

test("in a team the owner's High ends the wait and another member's does not", async () => {
  const { mintSession, MEMBER_COOKIE } = await import("@/lib/team/sessions");
  const { createWorkspace } = await import("@/lib/team/workspaces");
  const now = Date.now();
  const at = new Date(now).toISOString();
  const store = team.teamStore();
  const person = (id: string, role: "owner" | "member") => ({ id, name: id, role, status: "active" as const, color: "teal" as const, telegram: null, createdAt: at, createdBy: "claim" as const, revokedAt: null });
  const owner = person("m_owner", "owner"), other = person("m_member", "member");
  store.insertMember(owner);
  store.insertMember(other);
  const workspace = `w_${"a".repeat(32)}`;
  createWorkspace(store, owner, { id: workspace, name: "Shared", projects: ["project-a"] });
  store.putWorkspaceMember(workspace, other.id, "member", owner.id, at);
  const cookie = (id: string) => ({ cookie: `${MEMBER_COOKIE}=${mintSession(store, id, "claim", { surface: "desktop", browser: "chrome" }, now).value}` });

  expect((await patch({ priority: "high" }, cookie(other.id))).status).toBe(200);
  expect(stored()!.priority).toBe("high");
  expect(operatorDecisionPending(stored())).toBe(true);
  /* The card already reads High; the owner's choice still releases it. */
  expect((await patch({ priority: "high" }, cookie(owner.id))).status).toBe(200);
  expect(stored()!.prototypeReviews![0]!.release?.cause).toBe("operator-urgency");
});
