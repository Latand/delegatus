import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { injectStateWriteFaultForTests } from "@/lib/state/sqliteStateStore";
import { RUNNING_PAGE, RUNNING_ROTATE, SeatTickAccounting, SeatTickPassConflictError, type AccountingRow } from "./seatTickAccounting";
import { peer, peerEnvironment } from "./seatTickPeer.fixture";
import { emptySeatTickState, SEAT_TICK_RETIRED_WAKE_LIMIT, type SeatTickChildInput } from "./types";

const CONVERSATION = ["conversation", "seat"].join("_");

test("prepared wake survives reopening, rejects concurrent preparation and lands once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-"));
  try {
    const filename = path.join(dir, "state.sqlite");
    const first = new SeatTickAccounting(filename, "project");
    first.initialize(emptySeatTickState(), null);
    const before = first.readState();
    const wake = { clientMessageId: "original", conversationId: CONVERSATION, seatEpoch: 1,
      operationId: null, text: "frozen payload", preparedAt: "2026-09-05T11:00:00.000Z", commit: { proposal: false, reasons: [], fingerprint: "one", eventsThrough: 0, children: [] } };
    expect(first.prepare(before, wake)).toBe(true);
    const reopened = new SeatTickAccounting(filename, "project");
    expect(reopened.readState().outstandingWake).toEqual(wake);
    expect(reopened.prepare(before, { ...wake, clientMessageId: "replacement" })).toBe(false);
    expect(() => first.writeState(before)).toThrow("stale");
    expect(reopened.settle("wrong-key", reopened.readState(), "landed")).toBe(false);
    expect(reopened.readState().outstandingWake).toEqual(wake);
    expect(reopened.settle("original", { ...reopened.readState(), lastWakeAt: "2026-09-05T12:00:00.000Z" }, "landed")).toBe(true);
    expect(first.settle("original", before, "landed")).toBe(false);
    expect(first.readState().lastWakeAt).toBe("2026-09-05T12:00:00.000Z");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* The two ways an attempt ends (#1465): `unsent` is proven non-delivery and
   moves no stamp; only `landed` stamps and acknowledges. */
test("an attempt ended unsent moves no stamp and acknowledges nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-endings-"));
  try {
    const filename = path.join(dir, "state.sqlite");
    const accounting = new SeatTickAccounting(filename, "project");
    accounting.initialize({ ...emptySeatTickState(), lastWakeAt: "2026-09-05T10:00:00.000Z", quietSince: "2026-09-05T10:30:00.000Z" }, null);
    const wake = { clientMessageId: "attempt", conversationId: CONVERSATION, seatEpoch: 1, operationId: null,
      commit: { proposal: false, reasons: ["interval" as const], fingerprint: "one", eventsThrough: 9, children: [] } };
    expect(accounting.prepare(accounting.readState(), wake)).toBe(true);
    expect(accounting.settle("attempt", accounting.readState(), "unsent")).toBe(true);
    expect(accounting.readState()).toMatchObject({ outstandingWake: null, lastWakeAt: "2026-09-05T10:00:00.000Z", eventsThrough: null, quietSince: "2026-09-05T10:30:00.000Z" });
    /* The same attempt may be prepared again afterwards. */
    expect(accounting.prepare(accounting.readState(), wake)).toBe(true);
    expect(accounting.readState().outstandingWake).toEqual(wake);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function childInput(id: string, status: SeatTickChildInput["status"] = "running"): SeatTickChildInput {
  return { conversationId: id, title: id, status, outcome: null, terminalAt: null, activity: null };
}

test("a resolved launch stays acknowledged across a process restart and a recovered turn remains owed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-resolution-restart-"));
  const filename = path.join(dir, "state.sqlite");
  const childEnv: NodeJS.ProcessEnv = { ...process.env, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
  for (const [key, leaf] of [["HOME", "home"], ["XDG_CONFIG_HOME", "config"], ["TMPDIR", "tmp"], ["LLV_STATE_DIR", "state"]]) {
    const folder = path.join(dir, leaf!);
    fs.mkdirSync(folder);
    childEnv[key!] = folder;
  }
  const modulePath = path.join(import.meta.dir, "seatTickAccounting.ts");
  const run = async (recovered: boolean) => {
    const child = Bun.spawn([process.execPath, "-e", `
      const { SeatTickAccounting } = await import(${JSON.stringify(modulePath)});
      const accounting = new SeatTickAccounting(${JSON.stringify(filename)}, "project");
      const { emptySeatTickState } = await import(${JSON.stringify(path.join(import.meta.dir, "types.ts"))});
      accounting.initialize(emptySeatTickState(), null);
      const owner = accounting.owner("conversation_seat", 1);
      const candidate = accounting.child("child-row", "conversation_seat", "launch-one", {
        conversationId: "conversation_child", title: "Recovered worker", status: "terminal", outcome: "failed", terminalAt: "2026-09-05T11:00:00.000Z", activity: null,
      });
      accounting.discovery(owner, [{ child: candidate }]);
      accounting.ingest(accounting.get(candidate.key), null, [], "launch-unmaterialized");
      if (${recovered}) {
        const held = accounting.get(candidate.key);
        const source = accounting.source(held, "claude", "recovered-generation");
        accounting.ingest(held, source, [{ turnId: "recovered-turn", status: "completed", seq: 2, endOffset: 100 }]);
      }
      console.log(JSON.stringify(accounting.ready(10).map(row => ({ id: row.identity, outcome: row.input.outcome }))));
    `], { env: childEnv, stdout: "pipe", stderr: "pipe" });
    try {
      const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0) throw new Error(`accounting child exited ${code}: ${error}`);
      return JSON.parse(output) as { id: string; outcome: string }[];
    } finally { if (child.exitCode === null) { child.kill(); await child.exited; } }
  };
  try {
    const first = await run(false);
    expect(first).toHaveLength(1);
    expect(first[0]!.outcome).toBe("failed");
    const accounting = new SeatTickAccounting(filename, "project");
    const wake = { clientMessageId: "resolution-landed", conversationId: CONVERSATION, seatEpoch: 1, operationId: null,
      commit: { proposal: false, reasons: [], fingerprint: "resolution", eventsThrough: 0, children: [first[0]!.id] } };
    expect(accounting.prepare(accounting.readState(), wake)).toBe(true);
    expect(accounting.settle(wake.clientMessageId, { ...accounting.readState(), lastWakeAt: "2026-09-05T12:00:00.000Z" }, "landed")).toBe(true);
    const recovered = await run(true);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.outcome).toBe("finished");
    expect(recovered[0]!.id).not.toBe(first[0]!.id);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, 15_000);

test("replaying an existing ledger outcome still records later completions and advances its cursor", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-replay-outcomes-"));
  try {
    const accounting = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project");
    accounting.initialize(emptySeatTickState(), null);
    const owner = accounting.owner(CONVERSATION, 1);
    const child = accounting.child("child-row", CONVERSATION, "launch-one", childInput("conversation_child", "terminal"));
    accounting.discovery(owner, [{ child }]);
    const stored = accounting.get(child.key) as typeof child;
    const source = accounting.source(stored, "claude", "generation-one");
    source.cursor = { ...source.cursor, identity: "generation-one:1", offset: 100, initialSize: 100, atEnd: true };
    accounting.ingest(stored, source, [{ turnId: "turn-one", status: "completed", seq: 2, endOffset: 100 }]);
    const afterFirstPoll = accounting.get(child.key) as typeof child;
    const firstPollKey = afterFirstPoll.pollKey;
    const replay = accounting.get(source.key) as typeof source;
    replay.cursor = { ...replay.cursor, identity: "generation-one:1", offset: 200, initialSize: 200, atEnd: true };

    accounting.ingest(afterFirstPoll, replay, [
      { turnId: "turn-one", status: "completed", seq: 2, endOffset: 100 },
      { turnId: "turn-two", status: "completed", seq: 4, endOffset: 200 },
    ]);

    expect(accounting.ready(10).map((row) => row.tuple.at(-1))).toEqual(["turn-one", "turn-two"]);
    expect((accounting.get(source.key) as typeof source).cursor.offset).toBe(200);
    expect((accounting.get(child.key) as typeof child).pollKey).not.toBe(firstPollKey);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("repeated orphan-resolution polls account for every child within the bounded visit window", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-orphan-replay-"));
  try {
    const accounting = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project");
    accounting.initialize(emptySeatTickState(), null);
    const owner = accounting.owner(CONVERSATION, 1);
    const children = Array.from({ length: 63 }, (_, index) => accounting.child(
      `child-${index.toString().padStart(2, "0")}`, CONVERSATION, `launch-${index.toString().padStart(2, "0")}`,
      { ...childInput(`conversation_child_${index.toString().padStart(2, "0")}`, "terminal"), outcome: "failed" },
    ));
    accounting.discovery(owner, children.map((child) => ({ child, position: "head" as const })));

    for (let tick = 0; tick < 4; tick++) {
      const visits = accounting.pollPage(40);
      expect(visits.length).toBeLessThanOrEqual(40);
      for (const ticket of visits) {
        if (ticket.kind !== "poll") continue;
        const child = accounting.get(ticket.target);
        if (child?.kind !== "child") throw new Error("missing child provenance");
        accounting.ingest(child, null, [], "launch-unmaterialized");
        expect((accounting.get(child.key) as typeof child).pollKey).not.toBe(ticket.key);
      }
    }

    const outcomes = accounting.ready(100);
    expect(outcomes).toHaveLength(63);
    expect(new Set(outcomes.map((row) => row.child)).size).toBe(63);
    expect(accounting.page("poll", 100)).toHaveLength(63);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, 15_000);

/* Running tickets are a FIFO the check observes eight of and rotates four of,
   so every running child is observed on two consecutive checks once per cycle
   (#1465). The fixed identity-ordered eight this replaces never observed the
   ninth. */
test("running tickets rotate so every running child is observed on two consecutive checks, and one that stops running leaves the queue", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-running-"));
  try {
    const accounting = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project");
    accounting.initialize(emptySeatTickState(), null);
    const owner = accounting.owner(CONVERSATION, 1);
    const children = Array.from({ length: 12 }, (_, index) => accounting.child(`row-${index}`, CONVERSATION, `launch-${index}`, childInput(`child-${index}`)));
    accounting.discovery(owner, children.map((child) => ({ child })));
    expect(accounting.page("running", 60)).toHaveLength(12);

    const observed: string[][] = [];
    for (let check = 0; check < 6; check++) {
      const page = accounting.page("running", RUNNING_PAGE);
      observed.push(page.map((ticket) => ticket.kind === "running" ? (accounting.get(ticket.target) as { input: SeatTickChildInput }).input.conversationId : ""));
      accounting.rotateRunning(page.slice(0, RUNNING_ROTATE));
    }
    expect(observed[0]).toEqual(children.slice(0, 8).map((child) => child.input.conversationId));
    expect(observed[1]).toEqual([...children.slice(4, 12)].map((child) => child.input.conversationId));
    /* The twelfth child is observed on checks two and three in a row. */
    expect(observed[1]).toContain("child-11");
    expect(observed[2]).toContain("child-11");
    for (const child of children) {
      const seen = observed.map((page, index) => page.includes(child.input.conversationId) ? index : -1).filter((index) => index >= 0);
      expect(seen.some((index, position) => seen[position + 1] === index + 1)).toBe(true);
    }
    /* The queue still holds exactly one ticket per running child. */
    expect(accounting.page("running", 60)).toHaveLength(12);
    const rows = accounting.page("child", 60).flatMap((row) => row.kind === "child" ? [row] : []);
    expect(new Set(rows.map((row) => row.runningKey)).size).toBe(12);

    /* A child that stops running leaves the queue when it is polled; one that
       runs again re-enters at the tail. */
    const polled = accounting.page("poll", 1)[0]!;
    if (polled.kind !== "poll") throw new Error("fixture");
    const target = accounting.get(polled.target)!;
    if (target.kind !== "child") throw new Error("fixture");
    expect(target.pollKey).toBe(polled.key);
    accounting.ingest({ ...target, input: childInput(target.input.conversationId, "terminal") }, null, []);
    expect(accounting.page("running", 60)).toHaveLength(11);
    expect((accounting.get(target.key) as { runningKey: string | null }).runningKey).toBeNull();
    const again = accounting.page("poll", 60).find((ticket) => ticket.kind === "poll" && ticket.target === target.key)!;
    expect((accounting.get(target.key) as typeof target).pollKey).toBe(again.key);
    accounting.ingest({ ...(accounting.get(target.key) as typeof target), input: childInput(target.input.conversationId, "running") }, null, []);
    expect(accounting.page("running", 60)).toHaveLength(12);
    expect(accounting.page("running", 60).at(-1)!.kind === "running" && (accounting.page("running", 60).at(-1) as { target: string }).target).toBe(target.key);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* The legacy tick state is a bounded document written atomically: it is read
   whole and parsed once, so the migration is complete on the first read
   (#1465). No cursor, no window of checks, no partial import. */
test("the legacy JSON row is imported in one read, acknowledgments become rows, and a file that cannot be trusted blocks with its reason", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-legacy-"));
  try {
    const normalize = (raw: Record<string, unknown>) => ({ ...emptySeatTickState(), lastWakeAt: typeof raw.lastWakeAt === "string" ? raw.lastWakeAt : null });
    const crowd = Array.from({ length: 2_500 }, (_, index) => ["conversation", String(index)].join("_"));
    const legacy = path.join(dir, "seat-tick.json");
    fs.writeFileSync(legacy, JSON.stringify({ version: 2, projects: { viewer: { lastWakeAt: "2026-09-05T10:00:00.000Z", harvestedChildren: crowd }, other: {} } }));
    const viewer = new SeatTickAccounting(path.join(dir, "state.sqlite"), "viewer");
    viewer.migrateLegacy(legacy, normalize);
    expect(viewer.row()).toMatchObject({ migration: "ready", gap: null });
    expect(viewer.readState()).toMatchObject({ lastWakeAt: "2026-09-05T10:00:00.000Z", accounting: { gap: null } });
    expect(viewer.collection.snapshot().filter((row) => row.kind === "legacy")).toHaveLength(2_500);
    /* A project the file never named starts empty and ready. */
    const absent = new SeatTickAccounting(path.join(dir, "state.sqlite"), "unnamed");
    absent.migrateLegacy(legacy, normalize);
    expect(absent.row()).toMatchObject({ migration: "ready", gap: null });
    /* A file that is not a document, one whose projects are not an object and
       one whose acknowledgments are not identities each block with a reason. */
    const cases: [string, string][] = [
      ["{ not json", "legacy-json-malformed"],
      [JSON.stringify({ version: 2, projects: [] }), "legacy-projects-unreadable"],
      [JSON.stringify({ version: 2, projects: { blocked: { harvestedChildren: [42] } } }), "legacy-acknowledgments-unreadable"],
      [JSON.stringify({ version: 2, projects: { blocked: { outstandingWake: false } } }), "legacy-outstanding-unreadable"],
    ];
    for (const [body, gap] of cases) {
      const file = path.join(dir, `${gap}.json`);
      fs.writeFileSync(file, body);
      const blocked = new SeatTickAccounting(path.join(dir, `${gap}.sqlite`), "blocked");
      blocked.migrateLegacy(file, normalize);
      expect(blocked.row()).toMatchObject({ migration: "unknown", gap });
      expect(blocked.readState().accounting?.gap).toBe(gap);
    }
    /* Fixing the file unblocks the next read. */
    const fixable = path.join(dir, "legacy-json-malformed.json");
    fs.writeFileSync(fixable, JSON.stringify({ version: 2, projects: { blocked: {} } }));
    const unblocked = new SeatTickAccounting(path.join(dir, "legacy-json-malformed.sqlite"), "blocked");
    unblocked.migrateLegacy(fixable, normalize);
    expect(unblocked.row()).toMatchObject({ migration: "ready", gap: null });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* The seat record's revocations are read once per change (#1465): committed
   revocations for the project become predecessor owners, and an unchanged
   record is not read again. */
test("predecessor owners come from the seat record's committed revocations, read once per change", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-owners-"));
  try {
    const accounting = new SeatTickAccounting(path.join(dir, "state.sqlite"), "viewer");
    accounting.initialize(emptySeatTickState(), null);
    const predecessor = ["conversation", "predecessor"].join("_");
    let identity: string | null = "revision-1";
    let revocations: unknown[] | null = [
      { project: "viewer", conversationId: predecessor, seatEpoch: 6, revokedAt: "2026-09-05T10:00:00.000Z", successorConversationId: null },
      { project: "other", conversationId: ["conversation", "elsewhere"].join("_"), seatEpoch: 3, revokedAt: "2026-09-05T10:00:00.000Z", successorConversationId: null },
      { project: "viewer", conversationId: "not-a-conversation", seatEpoch: 5, revokedAt: "2026-09-05T10:00:00.000Z" },
    ];
    let reads = 0;
    const source = { identity: () => identity, revocations: () => { reads += 1; return revocations; } };
    expect(accounting.discoverRevokedOwners(source, (project) => project === "viewer")).toBe(false);
    const owners = accounting.page("owner", 20).flatMap((row) => row.kind === "owner" ? [row] : []);
    expect(owners.map((owner) => [owner.conversationId, owner.epoch])).toEqual([[predecessor, 6]]);
    expect(accounting.page("owner-poll", 20)).toHaveLength(1);
    /* Unchanged: not read again, no new rows. */
    const revision = accounting.row()!.revision;
    expect(accounting.discoverRevokedOwners(source, (project) => project === "viewer")).toBe(false);
    expect(accounting.row()!.revision).toBe(revision);
    expect(reads).toBe(1);
    /* A record that cannot be established is a gap until it changes, and so is
       one that cannot be read at all; an empty one is not. */
    identity = "revision-2";
    revocations = null;
    expect(accounting.discoverRevokedOwners(source, () => true)).toBe(true);
    expect(accounting.discoverRevokedOwners(source, () => true)).toBe(true);
    expect(reads).toBe(2);
    identity = null;
    expect(accounting.discoverRevokedOwners(source, () => true)).toBe(true);
    identity = "revision-3";
    revocations = [];
    expect(accounting.discoverRevokedOwners(source, () => true)).toBe(false);
    /* A contradictory owner for a recorded epoch is refused, never overwritten. */
    identity = "revision-4";
    revocations = [{ project: "viewer", conversationId: ["conversation", "impostor"].join("_"), seatEpoch: 6, revokedAt: "2026-09-05T11:00:00.000Z" }];
    expect(() => accounting.discoverRevokedOwners(source, (project) => project === "viewer")).toThrow("contradictory predecessor ownership");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("predecessor discovery resumes past recorded owners after reopening and caches only complete scans", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-history-"));
  try {
    const filename = path.join(dir, "state.sqlite");
    const accounting = new SeatTickAccounting(filename, "viewer");
    accounting.initialize(emptySeatTickState(), null);
    const history = Array.from({ length: 201 }, (_, index) => ({
      project: "viewer", conversationId: [CONVERSATION, index].join("_"),
      seatEpoch: index + 1, revokedAt: "2026-09-05T10:00:00.000Z",
    }));
    let reads = 0;
    const source = { identity: () => String(history.length), revocations: () => { reads++; return history; } };
    const discover = (store: SeatTickAccounting) => store.discoverRevokedOwners(source, project => project === "viewer");
    expect(discover(accounting)).toBe(true);
    expect(accounting.page("owner", 250)).toHaveLength(200);
    const reopened = new SeatTickAccounting(filename, "viewer");
    expect(discover(reopened)).toBe(false);
    expect(reopened.page("owner", 250)).toHaveLength(history.length);
    expect(reopened.page("owner-poll", 250)).toHaveLength(history.length);
    expect(discover(reopened)).toBe(false);
    expect(reads).toBe(2);
    // A new seat can arrive at the front of a long, already recorded list.
    history.unshift({ ...history[0]!, seatEpoch: 202, conversationId: [CONVERSATION, "new"].join("_") });
    expect(discover(reopened)).toBe(false);
    expect(reopened.page("owner-poll", 250)).toHaveLength(history.length);
    expect(reads).toBe(3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* The poll queue is FIFO by sequence, with a head lane in front of it (#1465):
   a child discovery classifies terminal, a ledger the budget cut, and a
   settled child promoted from the running window are read by the next visit
   rather than after every cold child ahead of them — and every child still
   holds exactly one poll ticket, the one its row points at. */
test("head tickets sort before the tail, a promotion moves a child's one ticket, and a stale ticket is dropped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-head-"));
  try {
    const accounting = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project");
    accounting.initialize(emptySeatTickState(), null);
    const owner = accounting.owner(CONVERSATION, 1);
    expect(accounting.page("owner-poll", 5).map((ticket) => ticket.kind === "owner-poll" && ticket.target)).toEqual([owner.key]);
    expect(owner.pollKey).toBe(accounting.page("owner-poll", 1)[0]!.key);
    const cold = Array.from({ length: 5 }, (_, index) => accounting.child(`cold-${index}`, CONVERSATION, `launch-cold-${index}`, childInput(`cold-${index}`, "terminal")));
    accounting.discovery(owner, cold.map((child) => ({ child })));
    /* The owner's ticket moved to the tail of its queue and its anchor is the
       one the page returned; the queue holds five tail tickets in order. */
    const advanced = accounting.get(owner.key)!;
    expect(advanced.kind === "owner" && advanced.pollKey).not.toBe(owner.pollKey);
    const order = () => accounting.page("poll", 60).map((ticket) => ticket.kind === "poll" ? (accounting.get(ticket.target) as { input: SeatTickChildInput }).input.conversationId : "");
    expect(order()).toEqual(["cold-0", "cold-1", "cold-2", "cold-3", "cold-4"]);
    /* A later discovery finds one terminal child and one running child: the
       terminal one enters at the head, the running one at the tail. */
    const found = accounting.child("found", CONVERSATION, "launch-found", childInput("found", "terminal"));
    const fresh = accounting.child("fresh", CONVERSATION, "launch-fresh", childInput("fresh"));
    accounting.discovery(accounting.get(owner.key) as typeof owner, [{ child: found, position: "head" }, { child: fresh, position: "tail" }]);
    expect(order()).toEqual(["found", "cold-0", "cold-1", "cold-2", "cold-3", "cold-4", "fresh"]);
    /* A poll re-queued at the head resumes first; one re-queued at the tail waits. */
    const first = accounting.get(found.key) as typeof found;
    accounting.ingest(first, null, [], false, "head");
    expect(order()).toEqual(["found", "cold-0", "cold-1", "cold-2", "cold-3", "cold-4", "fresh"]);
    accounting.ingest(accounting.get(found.key) as typeof found, null, [], false, "tail");
    expect(order()).toEqual(["cold-0", "cold-1", "cold-2", "cold-3", "cold-4", "fresh", "found"]);
    /* A promotion moves the child's one ticket to the head; promoting a
       child already there changes nothing. */
    accounting.promote(accounting.get(fresh.key) as typeof fresh);
    expect(order()).toEqual(["fresh", "cold-0", "cold-1", "cold-2", "cold-3", "cold-4", "found"]);
    const revision = accounting.row()!.revision;
    accounting.promote(accounting.get(fresh.key) as typeof fresh);
    expect(accounting.row()!.revision).toBe(revision);
    expect(accounting.page("poll", 60)).toHaveLength(7);
    /* Two heads keep their own order: the earlier promotion stays first. */
    accounting.promote(accounting.get(cold[4]!.key) as typeof fresh);
    expect(order()).toEqual(["fresh", "cold-4", "cold-0", "cold-1", "cold-2", "cold-3", "found"]);
    /* A ticket its child does not claim is dropped, and the claimed one stays. */
    const stale = accounting.page("poll", 1)[0]!;
    accounting.drop(stale);
    expect(order()).toEqual(["fresh", "cold-4", "cold-0", "cold-1", "cold-2", "cold-3", "found"]);
    accounting.collection.boundedPatch(1, tx => tx.put({ ...accounting.get(fresh.key) as typeof fresh, pollKey: null }));
    accounting.drop(stale);
    expect(order()).toEqual(["cold-4", "cold-0", "cold-1", "cold-2", "cold-3", "found"]);
    /* An ingest of a child whose ticket another controller already took is a
       no-op: no second ticket, no outcome rows. */
    const claimed = accounting.get(cold[0]!.key) as typeof fresh;
    accounting.ingest({ ...claimed, pollKey: stale.key }, null, [], false, "head");
    expect(order()).toEqual(["cold-4", "cold-0", "cold-1", "cold-2", "cold-3", "found"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("key-sweep accounting migrates lazily without losing cursors, acknowledgments or cold tickets", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-upgrade-"));
  try {
    const filename = path.join(dir, "state.sqlite");
    const accounting = new SeatTickAccounting(filename, "project");
    accounting.initialize(emptySeatTickState(), null);
    const owner = accounting.owner(CONVERSATION, 1);
    const child = accounting.child("child-row", CONVERSATION, "child-launch", childInput("child-row", "terminal"));
    accounting.discovery(owner, [{ child }]);
    const stored = accounting.get(child.key) as typeof child;
    const source = accounting.source(stored, "claude", "generation");
    source.cursor = { ...source.cursor, identity: "1:1", seq: 2, settledThrough: 2, offset: 100, initialSize: 100, atEnd: true };
    accounting.ingest(stored, source, [{ turnId: "turn-one", status: "completed", seq: 2, endOffset: 100 }]);
    const outcome = accounting.ready(1)[0]!;
    const wake = { clientMessageId: "landed", conversationId: CONVERSATION, seatEpoch: 1, operationId: null,
      commit: { proposal: false, reasons: [], fingerprint: "one", eventsThrough: 0, children: [outcome.identity] } };
    expect(accounting.prepare(accounting.readState(), wake)).toBe(true);
    accounting.settle(wake.clientMessageId, { ...accounting.readState(), lastWakeAt: "2026-09-05T12:00:00.000Z" }, "landed");
    const acknowledged = accounting.get(outcome.key);
    const cursor = accounting.get(source.key);
    // Persist exactly the owner/child shapes from the published predecessor.
    accounting.collection.boundedPatch(4, (tx) => {
      const oldOwner = { ...tx.get(owner.key)!, after: "child-z", through: "child-z" } as Record<string, unknown>;
      delete oldOwner.pollKey;
      const oldChild = { ...tx.get(child.key)! } as Record<string, unknown>;
      delete oldChild.pollKey;
      tx.put(oldOwner as never); tx.put(oldChild as never);
    });
    const reopened = new SeatTickAccounting(filename, "project");
    const migrated = reopened.owner(CONVERSATION, 1);
    expect(migrated.after).toBeNull();
    expect(migrated.pollKey).toBeTruthy();
    const poll = reopened.page("poll", 1)[0]!;
    const adopted = reopened.adoptPoll(reopened.get(child.key) as typeof child, poll.key);
    expect(adopted.pollKey).toBe(poll.key);
    reopened.discovery(migrated, [{ child }]);
    expect(reopened.page("child", 20)).toHaveLength(1);
    expect(reopened.page("poll", 20)).toHaveLength(1);
    expect(reopened.get(outcome.key)).toEqual(acknowledged);
    expect(reopened.get(source.key)).toEqual(cursor);
    expect(reopened.ready(20)).toEqual([]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("cold FIFO visits remain reserved beside a full priority backlog", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-fair-"));
  try {
    const accounting = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project");
    accounting.initialize(emptySeatTickState(), null);
    const owner = accounting.owner(CONVERSATION, 1);
    const cold = Array.from({ length: 20 }, (_, n) => accounting.child(`cold-${n}`, CONVERSATION, `cold-launch-${n}`, childInput(`cold-${n}`, "terminal")));
    const priority = Array.from({ length: 60 }, (_, n) => accounting.child(`hot-${n}`, CONVERSATION, `hot-launch-${n}`, childInput(`hot-${n}`, "terminal")));
    accounting.discovery(owner, [...cold.map((child) => ({ child })), ...priority.map((child) => ({ child, position: "head" as const }))]);
    const seen = new Set<string>();
    for (let tick = 0; tick < 3; tick++) {
      const visits = accounting.pollPage(40);
      expect(visits).toHaveLength(40);
      const visitedCold = visits.filter((ticket) => ticket.kind === "poll" && cold.some((child) => child.key === ticket.target));
      expect(visitedCold.length).toBeGreaterThanOrEqual(8);
      for (const ticket of visits) if (ticket.kind === "poll") {
        const child = accounting.get(ticket.target) as ReturnType<typeof accounting.child>;
        const isCold = child.rowKey.startsWith("cold-");
        if (isCold) seen.add(child.rowKey);
        accounting.ingest(child, null, [], false, isCold ? "tail" : "head");
      }
    }
    expect(seen.size).toBe(20);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* Retirement (#1594) moves an attempt out of the fence and nowhere else. It is
   still the same attempt — key, payload, landing plan, dispatch record — and it
   is now the replaced seat's obligation rather than a hold on the successor's
   wake. */
test("an attempt retired to a superseded seat keeps everything except its fence", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-retire-"));
  try {
    const accounting = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project");
    accounting.initialize(emptySeatTickState(), null);
    const wake = { clientMessageId: "original", conversationId: CONVERSATION, seatEpoch: 140, operationId: null,
      text: "frozen payload", preparedAt: "2026-09-08T05:14:24.000Z",
      commit: { proposal: false, reasons: [], fingerprint: "fp-1", eventsThrough: 7, children: [] } };
    expect(accounting.prepare(accounting.readState(), wake)).toBe(true);
    const token = accounting.beginDispatch(accounting.readState().outstandingWake!)!;
    accounting.returnedDispatch("original", token, true);
    const held = accounting.readState().outstandingWake!;
    expect(held.dispatch).toMatchObject({ state: "refused" });

    const supersededBy = { conversationId: CONVERSATION, seatEpoch: 155 };
    const superseded = { reason: "seat-superseded" as const, supersededBy };
    expect(accounting.retire({ ...held, clientMessageId: "another" }, "2026-09-09T15:47:00.000Z", superseded)).toEqual({ retired: false, evicted: null });
    expect(accounting.retire(held, "2026-09-09T15:47:00.000Z", superseded)).toEqual({ retired: true, evicted: null });
    const retired = accounting.readState();
    expect(retired.outstandingWake).toBeNull();
    expect(retired.retiredWakes).toEqual([{ wake: held, retiredAt: "2026-09-09T15:47:00.000Z", supersededBy, reason: "seat-superseded" }]);
    /* The retired key stays bound in the layers that hold it, so the next wake
       folds it into its own identity rather than replaying it (#1746). */
    expect(retired.releasedWake).toEqual({ clientMessageId: "original", releasedAt: "2026-09-09T15:47:00.000Z" });

    /* The one thing it can never do again is enter transport: the admission
       fence claims the OUTSTANDING attempt, which this is no longer, and
       neither ending that could release one applies to it. */
    expect(accounting.beginDispatch(held)).toBeNull();
    expect(accounting.settleAbsent(held)).toBe(false);
    expect(accounting.settle("original", retired, "unsent")).toBe(false);
    expect(accounting.readState().retiredWakes).toHaveLength(1);

    /* The successor prepares against an empty fence, and its attempt and the
       retired one are accounted for separately. */
    expect(accounting.prepare(accounting.readState(), { ...wake, clientMessageId: "successor", seatEpoch: 155 })).toBe(true);
    expect(accounting.settleRetired("original")).toBe(true);
    expect(accounting.settleRetired("original")).toBe(false);
    expect(accounting.readState().retiredWakes).toEqual([]);
    expect(accounting.readState().outstandingWake).toMatchObject({ clientMessageId: "successor" });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* A transport call that was still out when the seat was superseded reports back
   to wherever its attempt now is, or the retired entry would claim a call is in
   flight for as long as the row lives. And a row at its retention bound makes
   room rather than refusing (#1746): refusing there kept the fence, which is
   the permanent fence #1602 said would come back after twenty rotations. What
   is dropped is the entry fenced longest ago, which credits nothing and fences
   nothing; a row with nothing old enough to drop still refuses. */
test("a transport return follows a retired attempt, and the retention bound makes room for the next one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-retire-bound-"));
  try {
    const accounting = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project");
    accounting.initialize(emptySeatTickState(), null);
    const supersededBy = { conversationId: CONVERSATION, seatEpoch: 999 };
    const superseded = { reason: "seat-superseded" as const, supersededBy };
    const prepared = (n: number) => new Date(Date.parse("2026-09-08T05:14:24.000Z") + n * 60_000).toISOString();
    const attempt = (n: number) => ({ clientMessageId: `attempt-${n}`, conversationId: CONVERSATION, seatEpoch: n, operationId: null,
      text: "frozen payload", preparedAt: prepared(n),
      commit: { proposal: false, reasons: [], fingerprint: `fp-${n}`, eventsThrough: n, children: [] } });

    expect(accounting.prepare(accounting.readState(), attempt(0))).toBe(true);
    const token = accounting.beginDispatch(accounting.readState().outstandingWake!)!;
    expect(accounting.retire(accounting.readState().outstandingWake!, "2026-09-09T15:47:00.000Z", superseded)).toEqual({ retired: true, evicted: null });
    accounting.returnedDispatch("attempt-0", token, true);
    expect(accounting.readState().retiredWakes[0]!.wake.dispatch).toEqual({ token, state: "refused" });

    for (let n = 1; n < SEAT_TICK_RETIRED_WAKE_LIMIT; n++) {
      expect(accounting.prepare(accounting.readState(), attempt(n))).toBe(true);
      expect(accounting.retire(accounting.readState().outstandingWake!, "2026-09-09T15:47:00.000Z", superseded)).toEqual({ retired: true, evicted: null });
    }
    expect(accounting.readState().retiredWakes).toHaveLength(SEAT_TICK_RETIRED_WAKE_LIMIT);

    /* Nothing on the row is old enough to drop, so the bound still refuses and
       the attempt stays outstanding — a fence, but one that ends by itself as
       soon as an entry ages out. */
    const overflow = attempt(SEAT_TICK_RETIRED_WAKE_LIMIT);
    expect(accounting.prepare(accounting.readState(), overflow)).toBe(true);
    expect(accounting.retire(accounting.readState().outstandingWake!, "2026-09-09T15:47:00.000Z", superseded, Date.parse("2026-09-08T00:00:00.000Z"))).toEqual({ retired: false, evicted: null });
    expect(accounting.readState().outstandingWake).toMatchObject({ clientMessageId: overflow.clientMessageId });

    /* With entries past their own bound, the one prepared longest ago makes
       room and is named, so the journal can record which key left the row. */
    expect(accounting.retire(accounting.readState().outstandingWake!, "2026-09-09T15:47:00.000Z", superseded, Date.parse(prepared(1)))).toEqual({ retired: true, evicted: "attempt-0" });
    const after = accounting.readState();
    expect(after.retiredWakes).toHaveLength(SEAT_TICK_RETIRED_WAKE_LIMIT);
    expect(after.retiredWakes.map((entry) => entry.wake.clientMessageId)).not.toContain("attempt-0");
    expect(after.retiredWakes.at(-1)!.wake.clientMessageId).toBe(overflow.clientMessageId);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* The age retirement (#1746) is the second reason an attempt may leave the
   fence, and the row has to be able to hold one: it names no superseding seat,
   because the seat never moved. */
test.each(["dispatch", "operation"] as const)("retirement refuses a concurrent %s change under the same wake key", change => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-retirement-race-"));
  try {
    const accounting = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project");
    accounting.initialize(emptySeatTickState(), null);
    accounting.prepare(accounting.readState(), { clientMessageId: "aged", conversationId: CONVERSATION, seatEpoch: 169,
      operationId: null, text: "wake", preparedAt: "2026-10-15T00:33:00.000Z",
      commit: { proposal: false, reasons: [], fingerprint: "fp", eventsThrough: 7, children: [] } });
    const observed = accounting.readState().outstandingWake!;
    if (change === "dispatch") accounting.beginDispatch(observed);
    else accounting.writeState({ ...accounting.readState(), outstandingWake: { ...observed, operationId: "accepted" } });
    expect(accounting.retire(observed, "2026-10-15T05:03:00.000Z", { reason: "unresolved-age", supersededBy: null }))
      .toEqual({ retired: false, evicted: null });
    expect(accounting.readState().outstandingWake?.clientMessageId).toBe(observed.clientMessageId);
    expect(accounting.readState().retiredWakes).toEqual([]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("an attempt retired on its age bound is stored with its reason and no superseding seat", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-accounting-retire-age-"));
  try {
    const accounting = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project");
    accounting.initialize(emptySeatTickState(), null);
    const wake = { clientMessageId: "aged", conversationId: CONVERSATION, seatEpoch: 169, operationId: null,
      text: "frozen payload", preparedAt: "2026-09-18T03:31:36.000Z",
      commit: { proposal: false, reasons: [], fingerprint: "fp-1", eventsThrough: 7, children: [] } };
    expect(accounting.prepare(accounting.readState(), wake)).toBe(true);
    const held = accounting.readState().outstandingWake!;
    expect(accounting.retire(held, "2026-09-18T05:31:36.000Z", { reason: "unresolved-age", supersededBy: null }))
      .toEqual({ retired: true, evicted: null });

    /* Written, and read back through the row decoder the way a later check
       reads it. */
    const stored = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project").readState();
    expect(stored.outstandingWake).toBeNull();
    expect(stored.retiredWakes).toEqual([{ wake: held, retiredAt: "2026-09-18T05:31:36.000Z", supersededBy: null, reason: "unresolved-age" }]);
    expect(stored.releasedWake).toEqual({ clientMessageId: "aged", releasedAt: "2026-09-18T05:31:36.000Z" });

    /* And it is as unable to enter transport again as a superseded one. */
    expect(accounting.beginDispatch(held)).toBeNull();
    expect(accounting.settle("aged", stored, "unsent")).toBe(false);
    expect(accounting.settleRetired("aged")).toBe(true);
    expect(accounting.readState().retiredWakes).toEqual([]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test("agenda versions survive retained delivery and reopening, and unsent versions remain owed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-agenda-"));
  try {
    const filename = path.join(dir, "state.sqlite");
    const accounting = new SeatTickAccounting(filename, "project");
    accounting.initialize(emptySeatTickState(), null);
    const wake = { clientMessageId: "agenda", conversationId: CONVERSATION, seatEpoch: 1, operationId: null,
      commit: { proposal: false, reasons: ["unstarted-task" as const], fingerprint: "one", eventsThrough: 0, children: [], itemsShown: ["task@version"] } };
    expect(accounting.prepare(accounting.readState(), wake)).toBe(true);
    const reopened = new SeatTickAccounting(filename, "project");
    expect(reopened.readState().itemsShown).toBeUndefined();
    expect(reopened.readState().outstandingWake?.commit.itemsShown).toEqual(["task@version"]);
    expect(reopened.settle("agenda", reopened.readState(), "unsent")).toBe(true);
    expect(accounting.readState().itemsShown).toBeUndefined();
    expect(accounting.prepare(accounting.readState(), { ...wake, clientMessageId: "delivered" })).toBe(true);
    expect(reopened.settle("delivered", { ...reopened.readState(), lastWakeAt: "2026-09-05T12:00:00.000Z" }, "landed")).toBe(true);
    expect(new SeatTickAccounting(filename, "project").readState().itemsShown).toEqual(["task@version"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("expired dispatch fencing and late receipts compare tokens and preserve operation evidence", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-dispatch-tokens-"));
  try {
    const store = new SeatTickAccounting(path.join(dir, "state.sqlite"), "project");
    store.initialize(emptySeatTickState(), null);
    const at = "2026-09-05T12:00:00.000Z";
    const wake = { clientMessageId: "fenced-attempt", conversationId: CONVERSATION, seatEpoch: 1, operationId: null,
      preparedAt: at, text: "frozen payload", commit: { proposal: false, reasons: [], fingerprint: "one", eventsThrough: 0, children: [] } };
    store.prepare(store.readState(), wake);
    const token = store.beginDispatch(wake, at)!;
    const active = store.readState().outstandingWake!;
    expect(store.fenceExpiredDispatch({ ...active, dispatch: { ...active.dispatch!, token: "foreign" } }, at, 0)).toBe(false);
    expect(store.dispatchAdmitted(wake.clientMessageId, token)).toBe(true);
    expect(store.fenceExpiredDispatch(active, at, 0)).toBe(true);
    expect(store.dispatchAdmitted(wake.clientMessageId, token)).toBe(false);
    expect(store.confirmFencedAbsent(store.readState().outstandingWake!)).toBe(true);
    const next = store.beginDispatch(store.readState().outstandingWake!, at)!;
    expect(store.settle(wake.clientMessageId, { ...store.readState(), lastWakeAt: at }, "landed", null, active)).toBe(false);
    store.returnedDispatch(wake.clientMessageId, token, true, "old-operation");
    expect(store.readState().outstandingWake?.operationId).toBeNull();
    store.returnedDispatch(wake.clientMessageId, next, false, "current-operation");
    const reopened = new SeatTickAccounting(store.filename, "project");
    expect(reopened.readState().outstandingWake).toMatchObject({ operationId: "current-operation", dispatch: { token: next, state: "returned", deadlineAt: at } });
    const legacy = new SeatTickAccounting(store.filename, "legacy");
    legacy.initialize(emptySeatTickState(), null);
    legacy.prepare(legacy.readState(), wake);
    const oldToken = legacy.beginDispatch(wake)!;
    const beforeReturn = legacy.readState().outstandingWake!;
    legacy.returnedDispatch(wake.clientMessageId, oldToken, false, "late-operation");
    const returned = legacy.readState().outstandingWake!;
    expect(legacy.fenceExpiredDispatch(beforeReturn, at, 0)).toBe(false);
    expect(legacy.readState().outstandingWake).toEqual(returned);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test.each([false, true])("real form plans survive reopening and credit only frozen visible rows (cropped=%s)", async cropped => {
  const { seatTickFormPage } = await import("./seatTickForms");
  const { seatTickWakeCommitPlan } = await import("./seatTick");
  const now = Date.parse("2026-11-12T12:00:00Z");
  const formPage = seatTickFormPage({ now, state: emptySeatTickState(), decisionForms: { count: 1, rows: [{ id: "prototype:round-fixture", kind: "prototype", title: "Choose", since: "2026-11-10T12:00:00Z", subject: { reviewId: "round-fixture" }, evidence: [], stale: false, taskId: null }] } } as never)!;
  const text = formPage.lines.join("\n");
  const commit = seatTickWakeCommitPlan({ kind: "wake", reasons: [], items: [], deferred: 0, skippedChildren: { stale: 0, unreadable: 0, unchanged: 0 }, gaps: [], formPage }, { fingerprint: "form-page", eventsThrough: 0, frozenText: text })!;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "form-plan-record-"));
  try {
    const filename = path.join(directory, "state.sqlite");
    const first = new SeatTickAccounting(filename, "project"); first.initialize(emptySeatTickState(), null);
    const wake = { clientMessageId: "form-plan", conversationId: CONVERSATION, seatEpoch: 1, operationId: null, text: cropped ? "Form row was cropped" : text, commit };
    expect(first.prepare(first.readState(), wake)).toBe(true);
    const reopened = new SeatTickAccounting(filename, "project");
    expect(reopened.readState().outstandingWake!.commit.formPage).toEqual(commit.formPage);
    expect(reopened.settle(wake.clientMessageId, { ...reopened.readState(), lastWakeAt: new Date(now).toISOString() }, "landed")).toBe(true);
    expect(reopened.readState().formPageAfter).toBe(cropped ? undefined : "prototype:round-fixture");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("an invalid persisted form plan raises a decode error and leaves another project writable", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bad-form-plan-record-"));
  try {
    const filename = path.join(directory, "state.sqlite");
    const broken = new SeatTickAccounting(filename, "broken"); broken.initialize(emptySeatTickState(), null);
    const state = broken.readState();
    const bad = { clientMessageId: "bad-form", conversationId: CONVERSATION, seatEpoch: 1, operationId: null, text: "not the row", commit: { proposal: false, reasons: [], fingerprint: "bad-form", eventsThrough: 0, children: [], formPage: { lines: ["not the row"], rows: [{ id: "prototype:round-fixture", line: "unproved row" }] } } };
    // Supply a malformed retained record, then require the actual decoder.
    expect(broken.prepare(state, bad)).toBe(true);
    expect(() => new SeatTickAccounting(filename, "broken").readState()).toThrow("seat-tick-v3 SQLite row is malformed");
    const other = new SeatTickAccounting(filename, "other"); other.initialize(emptySeatTickState(), null);
    expect(other.readState().outstandingWake).toBeNull();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

/** A project with `count` children waiting in the poll queue. */
function passFixture(name: string, count: number, state = emptySeatTickState(), status: SeatTickChildInput["status"] = "terminal") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  const filename = path.join(dir, "state.sqlite");
  const accounting = new SeatTickAccounting(filename, "project");
  accounting.initialize(state, null);
  const owner = accounting.owner(CONVERSATION, 1);
  const children = Array.from({ length: count }, (_, index) => accounting.child(`child-${index}`, CONVERSATION, `launch-${index}`,
    childInput(`conversation_child_${index}`, status)));
  accounting.discovery(owner, children.map(child => ({ child })));
  return { dir, filename, accounting, keys: children.map(child => child.key) };
}
type Child = Extract<AccountingRow, { kind: "child" }>;
function pollOnce(accounting: SeatTickAccounting, childKey: string, turnId: string, offset = 100): void {
  const child = accounting.get(childKey) as Child;
  const source = accounting.source(child, "claude", `generation-of-${child.rowKey}`);
  source.cursor = { ...source.cursor, identity: `${source.generation}:1`, offset, initialSize: offset, atEnd: true };
  accounting.ingest(child, source, [{ turnId, status: "completed", seq: 2, endOffset: offset }]);
}
/** Rows without the counters a commit count moves. */
const rowsOf = (accounting: SeatTickAccounting) => accounting.collection.snapshot()
  .map(row => row.kind === "project" ? { ...row, revision: 0 } : row).sort((a, b) => a.key < b.key ? -1 : 1);
/** Every child holds exactly one poll ticket and every ticket has its child. */
function expectQueuesWhole(accounting: SeatTickAccounting, count: number): void {
  const rows = accounting.collection.snapshot();
  const tickets = rows.filter(row => row.kind === "poll");
  const children = rows.filter((row): row is Child => row.kind === "child");
  expect(children).toHaveLength(count);
  expect(tickets.map(row => row.key).sort()).toEqual(children.map(row => row.pollKey!).sort());
}

test("a pass writes many polls in one commit and leaves the rows separate commits would", () => {
  const passed = passFixture("seat-pass-one", 12);
  const single = passFixture("seat-pass-each", 12);
  try {
    const before = passed.accounting.collection.revision();
    const observer = new SeatTickAccounting(passed.filename, "project");
    passed.accounting.openPass();
    for (const f of [passed, single]) {
      const targets = (limit: number) => f.accounting.page("poll", limit).map(row => row.kind === "poll" && row.target);
      for (const id of f.keys.slice(0, 3)) pollOnce(f.accounting, id, "turn-one");
      // The three moved tickets leave room for the ones stored behind them.
      expect(targets(4)).toEqual(f.keys.slice(3, 7));
      for (const id of f.keys.slice(3)) pollOnce(f.accounting, id, "turn-one");
      // The next reads of the same check follow its own held moves.
      expect(f.accounting.ready(100)).toHaveLength(12);
      expect(targets(4)).toEqual(f.keys.slice(0, 4));
      f.accounting.promote(f.accounting.get(f.keys[7]!) as Child);
      expect(f.accounting.pollPage(1)).toHaveLength(1);
      expect((f.accounting.page("poll", 1)[0] as { target: string }).target).toBe(f.keys[7]!);
    }
    expect(passed.accounting.collection.revision()).toBe(before);
    expect(observer.ready(100)).toHaveLength(0);
    passed.accounting.commitPass();
    expect(passed.accounting.collection.revision()).toBe(before + 1);
    expect(observer.ready(100)).toHaveLength(12);
    expect(rowsOf(passed.accounting)).toEqual(rowsOf(single.accounting));
    expectQueuesWhole(observer, 12);
    // Nothing waits, so nothing more is written.
    passed.accounting.commitPass();
    expect(passed.accounting.collection.revision()).toBe(before + 1);
  } finally { for (const f of [passed, single]) fs.rmSync(f.dir, { recursive: true, force: true }); }
}, 15_000);

test("a queue page reads through a pass that holds more tickets than one page may ask for", () => {
  const f = passFixture("seat-pass-page", 2);
  try {
    f.accounting.openPass();
    for (const id of f.keys) {
      const child = f.accounting.get(id) as Child;
      const source = f.accounting.source(child, "claude", `generation-of-${child.rowKey}`);
      f.accounting.ingest(child, source, Array.from({ length: 256 }, (_, index) => ({ turnId: `turn-${index}`, status: "completed" as const, seq: index + 1, endOffset: index + 1 })));
    }
    expect(f.accounting.passDue()).toBe(true);
    const held = f.accounting.page("ready", 20).map(row => row.key);
    f.accounting.commitPass();
    expect(held).toHaveLength(20);
    expect(f.accounting.page("ready", 20).map(row => row.key)).toEqual(held);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test("a process killed between two commits of a pass leaves whole queues and the lost polls are read again", async () => {
  const f = passFixture("seat-pass-killed", 6);
  const child = Bun.spawn([process.execPath, "-e", `
    const { SeatTickAccounting } = await import(${JSON.stringify(path.join(import.meta.dir, "seatTickAccounting.ts"))});
    const accounting = new SeatTickAccounting(${JSON.stringify(f.filename)}, "project");
    const poll = ${pollOnce.toString()};
    const keys = ${JSON.stringify(f.keys)};
    accounting.openPass();
    for (const id of keys.slice(0, 3)) poll(accounting, id, "turn-one");
    accounting.commitPass();
    for (const id of keys.slice(3)) poll(accounting, id, "turn-one");
    if (accounting.passAge() === null) throw new Error("nothing was held");
    process.kill(process.pid, "SIGKILL");
  `], { env: peerEnvironment(f.dir), stdout: "pipe", stderr: "pipe" });
  try {
    // A slow disk may log a lock wait here; an error of the script exits by itself, unkilled.
    const [error] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(child.signalCode, error).toBe("SIGKILL");
    const reopened = new SeatTickAccounting(f.filename, "project");
    expectQueuesWhole(reopened, 6);
    expect(reopened.ready(100).map(row => row.child)).toEqual(f.keys.slice(0, 3));
    for (const id of f.keys.slice(3)) expect(reopened.source(reopened.get(id) as Child, "claude", `generation-of-${(reopened.get(id) as Child).rowKey}`).cursor.offset).toBe(0);
    // The next check polls everyone; the kept outcomes are not owed twice.
    reopened.openPass();
    for (const id of f.keys) pollOnce(reopened, id, "turn-one");
    reopened.commitPass();
    expect(new SeatTickAccounting(f.filename, "project").ready(100).map(row => row.child)).toEqual(f.keys);
    expectQueuesWhole(reopened, 6);
  } finally { if (child.exitCode === null && child.signalCode === null) { child.kill(); await child.exited; } fs.rmSync(f.dir, { recursive: true, force: true }); }
}, 15_000);

test("a pass another controller overtook is refused whole, and that controller's rows stand", () => {
  const f = passFixture("seat-pass-overtaken", 3);
  try {
    const other = new SeatTickAccounting(f.filename, "project");
    const overtake = (hold: () => void, move: () => void) => {
      f.accounting.openPass();
      hold();
      move();
      const stands = JSON.stringify(rowsOf(other));
      expect(() => f.accounting.commitPass()).toThrow(SeatTickPassConflictError);
      expect(JSON.stringify(rowsOf(other))).toBe(stands);
      expect(f.accounting.passAge()).toBeNull();
    };
    // A poll takes a sequence number.
    overtake(() => pollOnce(f.accounting, f.keys[0]!, "turn-mine"), () => pollOnce(other, f.keys[1]!, "turn-theirs"));
    // A promotion takes one too, at the head of the queue, where it meets no row of this pass.
    overtake(() => pollOnce(f.accounting, f.keys[0]!, "turn-mine"), () => other.promote(other.get(f.keys[1]!) as Child));
    // The project's own state takes none; the moved revision is what refuses.
    overtake(() => pollOnce(f.accounting, f.keys[2]!, "turn-mine"), () => other.writeState({ ...other.readState(), quietSince: "2026-09-05T10:00:00.000Z" }));
    expect(other.ready(10).map(row => row.tuple.at(-1))).toEqual(["turn-theirs"]);
    // The instance works on from what the other one left.
    pollOnce(f.accounting, f.keys[0]!, "turn-again");
    f.accounting.commitPass();
    expect(other.ready(10).map(row => row.tuple.at(-1))).toEqual(["turn-theirs", "turn-again"]);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
}, 15_000);

test("a pass keeps the wake another process prepared while it was open", () => {
  const f = passFixture("seat-pass-wake", 1);
  try {
    const other = new SeatTickAccounting(f.filename, "project");
    f.accounting.openPass();
    pollOnce(f.accounting, f.keys[0]!, "turn-one");
    const wake = { clientMessageId: "while-open", conversationId: CONVERSATION, seatEpoch: 1, operationId: null,
      commit: { proposal: false, reasons: [], fingerprint: "one", eventsThrough: 0, children: [] } };
    expect(other.prepare(other.readState(), wake)).toBe(true);
    // The pass is still held, so a wake write on the same instance is refused.
    expect(() => f.accounting.cancelUndispatched(wake)).toThrow("open queue pass");
    expect(() => f.accounting.commitPass()).toThrow(SeatTickPassConflictError);
    expect(other.readState().outstandingWake).toEqual(wake);
    expect(other.ready(10)).toHaveLength(0);
    // The next pass opens on the row that carries the wake, and leaves it there.
    pollOnce(f.accounting, f.keys[0]!, "turn-one");
    f.accounting.commitPass();
    expect(other.readState().outstandingWake).toEqual(wake);
    expect(other.ready(10)).toHaveLength(1);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

const wakeFor = (children: string[]) => ({ clientMessageId: "named-wake", conversationId: CONVERSATION, seatEpoch: 1, operationId: null,
  commit: { proposal: false, reasons: [], fingerprint: "one", eventsThrough: 0, children } });
const LAND = `return accounting.settle("named-wake", { ...accounting.readState(), lastWakeAt: "2026-09-05T12:00:00.000Z" }, "landed");`;
/** Run `move` once, right after this instance's stored read of `id` returned. */
function afterStoredRead(accounting: SeatTickAccounting, id: string, move: () => void): () => void {
  const store = accounting.collection;
  const read = store.get.bind(store);
  let moved = false;
  store.get = (wanted) => {
    const row = read(wanted);
    if (wanted === id && !moved) { moved = true; move(); }
    return row;
  };
  return () => { store.get = read; expect(moved).toBe(true); };
}

test("a wake another process lands after a pass read its outcome stays landed", () => {
  const f = passFixture("seat-pass-landed", 1);
  try {
    pollOnce(f.accounting, f.keys[0]!, "turn-one");
    const outcome = f.accounting.ready(1)[0]!;
    expect(f.accounting.prepare(f.accounting.readState(), wakeFor([outcome.identity]))).toBe(true);
    f.accounting.openPass();
    // The other process acknowledges between this pass's read of the owed row and its move of it.
    const restore = afterStoredRead(f.accounting, outcome.key, () => expect(peer<boolean>(f.dir, f.filename, "project", LAND)).toBe(true));
    try { f.accounting.defer(outcome); } finally { restore(); }
    expect(() => f.accounting.commitPass()).toThrow(SeatTickPassConflictError);
    const left = peer<{ status: string; landingKey: string; tickets: number; outstanding: unknown }>(f.dir, f.filename, "project", `
      const { status, landingKey } = accounting.get(${JSON.stringify(outcome.key)});
      return { status, landingKey, tickets: accounting.page("ready", 10).length, outstanding: accounting.readState().outstandingWake };`);
    expect(left).toEqual({ status: "acknowledged", landingKey: "named-wake", tickets: 0, outstanding: null });
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
}, 30_000);

test("a child read before the first move of a pass keeps what another writer stamped on it since", () => {
  const f = passFixture("seat-pass-read-first", 1);
  try {
    pollOnce(f.accounting, f.keys[0]!, "turn-one");
    const outcome = f.accounting.ready(1)[0]!;
    expect(f.accounting.prepare(f.accounting.readState(), wakeFor([outcome.identity]))).toBe(true);
    const other = new SeatTickAccounting(f.filename, "project");
    f.accounting.openPass();
    const child = f.accounting.get(f.keys[0]!) as Child;
    expect(other.settle("named-wake", { ...other.readState(), lastWakeAt: "2026-09-05T12:00:00.000Z" }, "landed")).toBe(true);
    f.accounting.ingest(child, null, []);
    expect(() => f.accounting.commitPass()).toThrow(SeatTickPassConflictError);
    expect((other.get(f.keys[0]!) as Child).harvestedEpoch).toBe(1);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
}, 15_000);

test("a row a pass found absent and another process then wrote refuses the pass", () => {
  // A wake from before outcomes were rows names the conversation; its landing writes the legacy row.
  const f = passFixture("seat-pass-absent", 1, { ...emptySeatTickState(), outstandingWake: wakeFor(["conversation_child_0"]) });
  try {
    const legacy = ["legacy", "project", "conversation_child_0"].join("/");
    f.accounting.openPass();
    const fail = () => f.accounting.ingest(f.accounting.get(f.keys[0]!) as Child, null, [], true);
    const restore = afterStoredRead(f.accounting, legacy, () => expect(peer<boolean>(f.dir, f.filename, "project", LAND)).toBe(true));
    try { fail(); } finally { restore(); }
    expect(() => f.accounting.commitPass()).toThrow(SeatTickPassConflictError);
    expect(f.accounting.collection.get(legacy)).toMatchObject({ kind: "legacy", reconciled: true });
    // Read again, the outcome carries the doubt that landing left.
    fail();
    f.accounting.commitPass();
    expect(f.accounting.collection.snapshot().flatMap(row => row.kind === "outcome" ? [row.gap] : [])).toEqual(["legacy-delivery-ambiguous"]);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
}, 30_000);

test("a ticket from a refused pass moves nothing once its key belongs to another child", () => {
  const f = passFixture("seat-pass-stale", 2, emptySeatTickState(), "running");
  try {
    const other = new SeatTickAccounting(f.filename, "project");
    const [mine, theirs] = f.keys as [string, string];
    const kept = () => {
      const child = other.get(theirs) as Child;
      return [other.get(child.pollKey!), other.get(child.runningKey!)].map(row => row && "target" in row ? row.target : null);
    };
    f.accounting.openPass();
    // Both sides take the same next numbers for different children.
    f.accounting.rotateRunning([f.accounting.get((f.accounting.get(mine) as Child).runningKey!)!]);
    f.accounting.promote(f.accounting.get(mine) as Child);
    const stale = f.accounting.get(mine) as Child;
    const tickets = [f.accounting.get(stale.pollKey!)!, f.accounting.get(stale.runningKey!)!] as const;
    other.rotateRunning([other.get((other.get(theirs) as Child).runningKey!)!]);
    other.promote(other.get(theirs) as Child);
    const claimed = other.get(theirs) as Child;
    expect([claimed.pollKey, claimed.runningKey]).toEqual([stale.pollKey, stale.runningKey]);
    expect(() => f.accounting.commitPass()).toThrow(SeatTickPassConflictError);
    const before = JSON.stringify(rowsOf(other));
    f.accounting.drop(tickets[0]);
    f.accounting.rotateRunning([tickets[1]]);
    f.accounting.ingest(stale, null, [], true);
    f.accounting.rotateCold([stale]);
    f.accounting.commitPass();
    expect(kept()).toEqual([theirs, theirs]);
    expect(JSON.stringify(rowsOf(other))).toBe(before);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
}, 15_000);

test("a commit the database refuses leaves the pass for the retry", () => {
  const f = passFixture("seat-pass-refused", 2);
  try {
    f.accounting.openPass();
    for (const id of f.keys) pollOnce(f.accounting, id, "turn-one");
    injectStateWriteFaultForTests({ site: "commit", collection: "seat-tick-v3", times: 1, error: new Error("commit refused") });
    expect(() => f.accounting.commitPass()).toThrow("commit refused");
    expect(new SeatTickAccounting(f.filename, "project").ready(10)).toHaveLength(0);
    f.accounting.commitPass();
    expect(new SeatTickAccounting(f.filename, "project").ready(10)).toHaveLength(2);
    expectQueuesWhole(f.accounting, 2);
  } finally { injectStateWriteFaultForTests(null); fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test("a state write that changes nothing is skipped, and never against another process's change", () => {
  const f = passFixture("seat-state-unchanged", 1);
  try {
    const other = new SeatTickAccounting(f.filename, "project");
    f.accounting.writeState({ ...f.accounting.readState(), quietSince: "2026-09-05T10:00:00.000Z" });
    const revision = f.accounting.collection.revision();
    const mine = f.accounting.readState();
    f.accounting.writeState(mine);
    f.accounting.rotateCold([{ ...(f.accounting.get(f.keys[0]!) as Child), pollKey: "poll/project/gone" }]);
    expect(f.accounting.collection.revision()).toBe(revision);
    expect(f.accounting.readState()).toEqual(mine);
    // The same rows as before, but another process has moved on: refused, not skipped.
    other.writeState({ ...other.readState(), quietSince: "2026-09-05T11:00:00.000Z" });
    expect(() => f.accounting.writeState(mine)).toThrow("stale");
    // And writing the older value back over the newer one is a change.
    f.accounting.writeState({ ...f.accounting.readState(), quietSince: "2026-09-05T10:00:00.000Z" });
    expect(other.readState().quietSince).toBe("2026-09-05T10:00:00.000Z");
    expect(other.collection.revision()).toBe(revision + 2);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});
