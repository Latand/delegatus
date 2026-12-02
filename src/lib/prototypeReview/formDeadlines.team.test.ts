import { beforeAll, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { initializeStateCollectionsAsync } from "@/lib/state/sqliteStateStore";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import { stateLockWaitsInFlight } from "@/lib/state/lockWait";
import { leaveSeatLessons, roleMemoryCollection } from "@/lib/memory/roleStore";
import { POST as minePOST } from "@/app/api/legatus/decisions/[id]/mine/route";
import type { Member } from "@/lib/team/contract";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { teamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";
import { POST } from "@/app/api/projects/decisions/route";
import { PUT as settingsPUT } from "@/app/api/operator/settings/route";
import * as seatAgenda from "@/lib/monitor/seatAgenda";
import { readOperatorSettings } from "@/lib/operator/settings";
import { decisionsPOST } from "./http";
import { decidePrototype, prototypeDelivery } from "./decision";
import { prototypeWorld } from "./world";
import { settlePrototypeDeliveriesForTests } from "./deliveryWorker";
import { findSeatRound, mutateSeatRound } from "./seatRounds";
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

/** Wait for the next writer to queue behind a held file lock. */
async function holdWriter(file: string) {
  let release!: () => void;
  let held!: () => void;
  const holding = new Promise<void>(resolve => { held = resolve; });
  const done = withFileTransaction(file, "fixture writer is busy", () => { held(); return new Promise<void>(resolve => { release = resolve; }); });
  await holding;
  const queue = `${file}.write-locks`;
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
  const lock = await holdWriter(decisionLock(form.id));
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
  const lock = await holdWriter(decisionLock(form.id));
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

test("adoption checks the owner's session after SQLite write admission and before pruning or keeping a rule", async () => {
  setSystemTime(new Date(AT));
  try {
    const store = teamStore();
    const session = () => mintSession(store, "m_owner", "claim", { surface: "desktop", browser: "chrome" });
    const owner = session();
    const id = `pr_${"c".repeat(32)}`;
    const adopt = (value: string) => minePOST(new NextRequest(`http://localhost/api/legatus/decisions/${id}/mine`, {
      method: "POST", headers: { cookie: `${MEMBER_COOKIE}=${value}`, host: "localhost", "sec-fetch-site": "same-origin" },
    }), { params: Promise.resolve({ id }) });
    const lesson = leaveSeatLessons({ source: { origin: "seat", project: PROJECT, roleId: "orchestrator", fixRound: false, conversationId: SEAT }, now: AT,
      lessons: [{ scope: "project", rule: "Review adoption requests.", why: "Keep decisions attributable." }] });
    const ruleId = lesson.left[0]!.id;
    const rule = () => roleMemoryCollection()!.get(`r:${ruleId}`);
    const beforeRule = rule();
    using db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
    const insert = db.query("INSERT INTO legatus_decision_log(review_id, at, project, task_id, subject, author, answers, questions) VALUES (?, ?, ?, NULL, 'Adopt', ?, '[]', '[]')");
    const author = JSON.stringify({ kind: "legatus", conversationId: LEGATUS, ruleId });
    insert.run(id, AT, PROJECT, author);
    insert.run(`pr_${"d".repeat(32)}`, "2025-01-01T00:00:00.000Z", PROJECT, author);
    const log = () => db.query("SELECT * FROM legatus_decision_log ORDER BY review_id").all();
    const marks = () => db.query("SELECT * FROM legatus_decision_marks ORDER BY review_id").all();
    const before = { log: log(), marks: marks() };
    db.exec("BEGIN IMMEDIATE");
    const queued = adopt(owner.value);
    try {
      const waiting = () => stateLockWaitsInFlight().some(wait => wait.callSite === "state.transaction.legatus-decision-marks" && wait.attempts > 0);
      for (let i = 0; i < 100 && !waiting(); i++) await Bun.sleep(5);
      expect(waiting()).toBe(true);
      expect(store.revokeSession(owner.session.id, AT)).toBe(true);
      expect((await adopt(owner.value)).status).toBe(403);
    } finally { db.exec("ROLLBACK"); }
    expect((await queued).status).toBe(403);
    expect({ log: log(), marks: marks() }).toEqual(before);
    expect(rule()).toEqual(beforeRule);
    const accepted = await adopt(session().value);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ mine: { at: AT, by: { kind: "member", memberId: "m_owner" } }, rule: { id: ruleId, kept: true } });
    expect(rule()).toMatchObject({ keptByOperatorAt: AT });
  } finally { setSystemTime(); }
});

test("a queued installation switch write rechecks the owner before changing settings or waking Legatus", async () => {
  const store = teamStore();
  const session = () => mintSession(store, "m_owner", "claim", { surface: "desktop", browser: "chrome" });
  const put = (enabled: boolean, value: string) => settingsPUT(new NextRequest("http://localhost/api/operator/settings", {
    method: "PUT", headers: { host: "localhost", cookie: `${MEMBER_COOKIE}=${value}` },
    body: JSON.stringify({ legatusEnabled: enabled }),
  }));
  const owner = session();
  const wake = spyOn(seatAgenda, "notifyLegatus").mockImplementation(() => {});
  try {
    expect((await put(false, owner.value)).status).toBe(200);
    const before = readOperatorSettings();
    const lock = await holdWriter(path.join(process.env.LLV_STATE_DIR!, "operator-settings.json"));
    const waiting = put(true, owner.value);
    try {
      await lock.queued();
      expect(store.revokeSession(owner.session.id, AT)).toBe(true);
    } finally { await lock.release(); }
    expect((await waiting).status).toBe(403);
    expect(readOperatorSettings()).toEqual(before);
    expect(wake).not.toHaveBeenCalled();
    expect((await put(true, session().value)).status).toBe(200);
    expect(readOperatorSettings().legatus).toMatchObject({ enabled: true, changedBy: { kind: "member", memberId: "m_owner" } });
    expect(wake).toHaveBeenCalledTimes(1);
  } finally { wake.mockRestore(); }
});

test.each(["answer", "retry"] as const)("a %s requires a live session and project grant when the round changes", async action => {
  const form = await timedForm(`Decision admission ${action}`);
  const world = { ...prototypeWorld, orchestrator: () => SEAT };
  const initial = { reviewId: form.id, chosen: [], comment: "", skip: true as const };
  decidePrototype({ kind: "legatus", conversationId: LEGATUS, authorize() {} }, null, initial, world);
  mutateSeatRound(form.id, round => { round.decision!.delivery.failures = 3; });
  const saved = () => findSeatRound(form.id)!.decision!;
  const before = structuredClone(saved());
  const store = teamStore();
  const send = spyOn(prototypeDelivery, "send").mockResolvedValue({ state: "sent" });
  try {
    for (const change of ["revoke", "remove-project", "live"] as const) {
      store.putWorkspaceMember(WORKSPACE, "m_member", "member", "m_owner", AT);
      const member = mintSession(store, "m_member", "claim", { surface: "desktop", browser: "chrome" });
      const body = action === "retry" ? { reviewId: form.id, retry: true } : { ...initial, comment: "Confirmed." };
      const request = new NextRequest("http://localhost/api/projects/decisions", {
        method: "POST", headers: { host: "localhost", cookie: `${MEMBER_COOKIE}=${member.value}` },
        body: JSON.stringify({ ...body, project: PROJECT }),
      });
      const json = request.json.bind(request);
      request.json = async () => {
        const payload = await json();
        if (change === "revoke") expect(store.revokeSession(member.session.id, AT)).toBe(true);
        if (change === "remove-project") store.removeWorkspaceMember(WORKSPACE, "m_member");
        return payload;
      };
      const response = await decisionsPOST(request, world);
      await settlePrototypeDeliveriesForTests();
      if (change === "live") {
        expect(response.status).toBe(200);
        expect(send).toHaveBeenCalledTimes(1);
        expect(saved().revision).toBe(action === "answer" ? 2 : 1);
        expect(saved().delivery.state).toBe("sent");
        expect(saved().decidedBy).toEqual(action === "answer" ? { kind: "member", memberId: "m_member" } : before.decidedBy);
      } else {
        expect(response.status).toBe(change === "revoke" ? 401 : 403);
        expect(saved()).toEqual(before);
        expect(send).not.toHaveBeenCalled();
      }
    }
  } finally { send.mockRestore(); }
});
