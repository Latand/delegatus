import { beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { initializeStateCollectionsAsync } from "@/lib/state/sqliteStateStore";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import type { Member } from "@/lib/team/contract";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { teamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";
import { POST } from "@/app/api/projects/decisions/route";
import { decisionLock, publishPrototype } from "./store";
import { readFormDeadline, setFormDeadline } from "./formDeadlines";
import { questions } from "./questionnaire.fixture";

/* The operator's timer actions in a team install (build plan, slice 5): the
   wait for a round's decision lock can outlast a member's project access, so
   the production route admits the member again under that lock. */

const AT = "2026-12-01T10:00:00.000Z";
const PROJECT = "project-team-timer";
const SEAT = "conversation_seat_team_timer";
const LEGATUS = "conversation_legatus_team_timer";
const WORKSPACE = `w_${"b".repeat(32)}`;
const cookies: Record<string, string> = {};

function designate(project: string, conversationId: string) {
  const clientRequestId = `designate-${conversationId}`;
  beginOrchestratorSeatIntent({ project, conversationId, clientRequestId, mandate: "Answer forms", mode: "existing", now: AT });
  if (completeOrchestratorSeatIntent({ project, conversationId, clientRequestId, path: null, now: AT }).kind !== "activated") throw new Error("seat fixture");
}

beforeAll(async () => {
  const state = process.env.LLV_STATE_DIR!;
  await initializeStateCollectionsAsync(path.join(state, "state.sqlite"), []);
  designate(ensureLegatusProject(), LEGATUS);
  designate(PROJECT, SEAT);
  fs.writeFileSync(path.join(state, "operator-settings.json"), JSON.stringify({ schemaVersion: 1, legatus: { enabled: true, changedAt: AT, changedBy: { kind: "operator" } } }));
  const store = teamStore();
  const people = (["owner", "member"] as const).map(role => {
    const member: Member = { id: `m_${role}`, name: role, role, status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
    store.insertMember(member);
    cookies[role] = `${MEMBER_COOKIE}=${mintSession(store, member.id, "claim", { surface: "desktop", browser: "chrome" }).value}`;
    return member;
  });
  createWorkspace(store, people[0]!, { id: WORKSPACE, name: "Timer workspace", projects: [PROJECT] });
});

const post = (body: Record<string, unknown>, cookie: string) => POST(new NextRequest("http://localhost/api/projects/decisions", { method: "POST", body: JSON.stringify(body),
  headers: { cookie, host: "localhost", "sec-fetch-site": "same-origin", "content-type": "application/json" } }));

async function timedForm(key: string) {
  const form = await publishPrototype({ clientRequestId: key, title: key, questions }, null, { conversationId: SEAT }, PROJECT);
  await setFormDeadline({ reviewId: form.id, at: new Date(Date.now() + 30 * 60_000).toISOString(), basis: "Before the seat's next wake.", conversationId: LEGATUS, assertCaller: () => {} });
  return form;
}

/** Hold the round's decision lock until released, and see the queued request's ticket arrive behind it. */
async function holdDecisionLock(reviewId: string) {
  let release!: () => void;
  let held!: () => void;
  const holding = new Promise<void>(resolve => { held = resolve; });
  const done = withFileTransaction(decisionLock(reviewId), "prototype decision is busy", () => { held(); return new Promise<void>(resolve => { release = resolve; }); });
  await holding;
  const queue = `${decisionLock(reviewId)}.write-locks`;
  return {
    async queued() {
      for (let i = 0; i < 500 && fs.readdirSync(queue).length < 2; i++) await Bun.sleep(10);
      expect(fs.readdirSync(queue).length).toBeGreaterThanOrEqual(2);
    },
    async release() { release(); await done; },
  };
}

test("a member's queued timer action proceeds while the member still reaches the project", async () => {
  const store = teamStore();
  store.putWorkspaceMember(WORKSPACE, "m_member", "member", "m_owner", AT);
  const form = await timedForm("Queued and still allowed");
  const lock = await holdDecisionLock(form.id);
  const queued = post({ project: PROJECT, reviewId: form.id, deadline: "cancel" }, cookies.member!);
  await lock.queued();
  await lock.release();
  expect((await queued).status).toBe(200);
  expect(readFormDeadline(form.id)).toMatchObject({ state: "cancelled", history: [{ action: "set" }, { action: "cancel", by: { kind: "member", memberId: "m_member" } }] });
});

test("a member's timer action queued behind the decision lock is refused when access is revoked during the wait, and writes nothing", async () => {
  const store = teamStore();
  store.putWorkspaceMember(WORKSPACE, "m_member", "member", "m_owner", AT);
  const form = await timedForm("Queued then revoked");
  const before = JSON.stringify(readFormDeadline(form.id));
  const lock = await holdDecisionLock(form.id);
  const queued = post({ project: PROJECT, reviewId: form.id, deadline: "cancel" }, cookies.member!);
  await lock.queued();
  store.removeWorkspaceMember(WORKSPACE, "m_member");
  // A fresh request is refused at the route's gate.
  expect((await post({ project: PROJECT, reviewId: form.id, deadline: "extend" }, cookies.member!)).status).toBe(403);
  await lock.release();
  const refused = await queued;
  expect(refused.status).toBe(403);
  expect(JSON.stringify(readFormDeadline(form.id))).toBe(before);
  // The owner still acts on it.
  expect((await post({ project: PROJECT, reviewId: form.id, deadline: "cancel" }, cookies.owner!)).status).toBe(200);
  expect(readFormDeadline(form.id)?.history.at(-1)?.by).toEqual({ kind: "member", memberId: "m_owner" });
});
