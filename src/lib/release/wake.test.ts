import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { seatTickWakePayload } from "@/lib/monitor/report";
import { DEFAULT_SEAT_TICK_POLICY, seatTickDecision, seatTickWakeCommit, seatTickWakeCommitPlan } from "@/lib/monitor/seatTick";
import { SeatTickAccounting } from "@/lib/monitor/seatTickAccounting";
import { defaultSeatTickSettings, effectiveSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { seatTickStateForEpoch } from "@/lib/monitor/seatTickState";
import { emptySeatTickState, type SeatTickCheckInput } from "@/lib/monitor/types";

const now = Date.parse("2026-10-12T00:00:00Z");
const nextCheck = now + 5 * 60_000;
const first = { kind: "release-settled" as const, id: `release-settled:run:${now}`, label: "Release completed" };
const second = { ...first, id: `release-settled:run:${nextCheck}`, label: "Release published" };
const blocked = { kind: "release-blocked" as const, id: "release-blocked:episode", label: "Release needs attention" };

function input(): SeatTickCheckInput {
  return { project: "release", now,
    seat: { conversationId: "seat", seatEpoch: 1, path: null, designatedAt: null, turn: "idle", activity: null },
    pipelines: [], tasks: [], events: [], pullRequests: [], pullRequestsUnavailable: null, ownLanes: [], signals: [], children: [], childrenUnavailable: null,
    state: emptySeatTickState(), changeFingerprint: "unchanged", policy: DEFAULT_SEAT_TICK_POLICY,
    settings: effectiveSeatTickSettings(defaultSeatTickSettings("release"), now, 60_000),
    releaseAlerts: [first] };
}

function prepare(check: SeatTickCheckInput) {
  const { verdict, state } = seatTickDecision(check);
  if (verdict.kind !== "wake") throw new Error(`expected release wake, got ${verdict.kind}`);
  const payload = seatTickWakePayload({ ...verdict, project: check.project, now: check.now, signals: [], monitorPrompt: "Read the board." });
  const commit = seatTickWakeCommitPlan({ ...verdict, items: [...payload.items] },
    { fingerprint: check.changeFingerprint, eventsThrough: 0, frozenText: payload.text })!;
  const wake = { conversationId: check.seat!.conversationId!, seatEpoch: check.seat!.seatEpoch,
    clientMessageId: "release-wake", operationId: null, text: payload.text, commit };
  return { verdict, state, wake };
}

function rotate(check: SeatTickCheckInput): SeatTickCheckInput {
  const seat = { ...check.seat!, conversationId: "successor", seatEpoch: check.seat!.seatEpoch + 1 };
  return { ...check, state: seatTickStateForEpoch(check.state, seat.seatEpoch), seat };
}

test.each(["landed", "unsent"] as const)("release delivery after reopening and rotation (%s)", disposition => {
  const check = input();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-wake-"));
  try {
    const open = () => new SeatTickAccounting(path.join(dir, "state.sqlite"), check.project);
    const store = open();
    store.initialize(check.state, null);
    const { state, wake } = prepare({ ...check, state: store.readState() });
    expect(wake.text).toContain(first.id);
    expect(store.prepare(state, wake)).toBe(true);
    const reopened = open();
    const held = reopened.readState();
    expect(held.outstandingWake?.text).toBe(wake.text);
    const settled = disposition === "landed" ? seatTickWakeCommit(held, wake.commit, now) : held;
    expect(reopened.settle(wake.clientMessageId, settled, disposition)).toBe(true);
    const again = { ...check, now: nextCheck, state: open().readState() };
    const successor = rotate(again);
    if (disposition === "unsent") {
      expect(prepare(successor).wake.text).toContain(first.id);
      return;
    }
    expect(seatTickDecision(again).verdict.kind).not.toBe("wake");
    expect(seatTickDecision(successor).verdict.kind).not.toBe("wake");
    const busy = seatTickWakeCommit(again.state, { proposal: false, reasons: [], fingerprint: "other", eventsThrough: 0,
      children: [], itemsShown: Array.from({ length: 2001 }, (_, index) => `other-${index}@one`) }, now);
    const next = prepare(rotate({ ...again, state: busy, releaseAlerts: [first, second, blocked] }));
    expect(next.verdict.items.map(item => item.id)).toEqual([second.id, blocked.id]);
    expect(next.verdict.reasons.map(reason => reason.detail)).toEqual([second.label, blocked.label]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a blocker stays separate and is offered to a successor", () => {
  const check = { ...input(), releaseAlerts: [blocked] };
  const { state, wake } = prepare(check);
  const again = { ...check, now: nextCheck, state: seatTickWakeCommit({ ...state, outstandingWake: wake }, wake.commit, now) };
  expect(seatTickDecision(again).verdict.kind).not.toBe("wake");
  expect(prepare(rotate(again)).wake.commit.reasons).toEqual(["release-blocked"]);
});

test("a shortened line credits only the settlement whose full identity reached the seat", () => {
  const check = { ...input(), releaseAlerts: [{ ...first, label: "Release superseded; lane " + "detail ".repeat(800) }, second] };
  const { verdict, state, wake } = prepare(check);
  const line = wake.text.split("\n").find(line => line.startsWith(`- [signal] ${first.id} — Release superseded;`));
  if (!line) throw new Error("Missing settlement line");
  expect(line.endsWith("…")).toBe(true);
  expect(wake.text).not.toContain(second.id);
  const cut = wake.text.slice(0, wake.text.indexOf(first.id) + first.id.length - 1) + "…";
  expect(seatTickWakeCommitPlan(verdict, { fingerprint: check.changeFingerprint, eventsThrough: 0, frozenText: cut })?.itemsShown).toEqual([]);
  const missing = seatTickWakeCommit({ ...state, outstandingWake: { ...wake, text: cut } }, wake.commit, now);
  expect(prepare(rotate({ ...check, now: nextCheck, state: missing })).wake.text).toContain(first.id);
  const landed = seatTickWakeCommit({ ...state, outstandingWake: wake }, wake.commit, now);
  const retry = prepare({ ...check, now: nextCheck, state: landed });
  expect(retry.verdict.items.map(item => item.id)).toEqual([second.id]);
  expect(wake.commit.itemLines?.map(item => item.line)).toEqual([line]);
});
