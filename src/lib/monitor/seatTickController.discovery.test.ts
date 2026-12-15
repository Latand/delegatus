import { afterEach, beforeEach, setSystemTime, test, expect, spyOn } from "bun:test";
import {
  childFixture, childRig, emptySeatTickState, fs, HELD, MINUTE, NOW, path, runSeatTickCheck,
  SANDBOX, SeatTickAccounting, statePath,
} from "./seatTickController.fixture";
import { importLegacyOrchestratorSeats, mutateOrchestratorSeatStore, orchestratorSeatStoreSignature } from "@/lib/orchestrator/seatStore";
import { orchestratorSeatRevocationSource } from "@/lib/orchestrator/seats";
import { persistProjectAliases } from "@/lib/projects/aliases";

const previous = process.env.LLV_STATE_DIR;
beforeEach(() => {
  setSystemTime(NOW);
  process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(SANDBOX, "discovery-"));
});
afterEach(() => {
  setSystemTime();
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
});

function lineage(project: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    project, seatEpoch: i + 1, conversationId: `conversation_retired_${i + 1}`,
    revokedAt: new Date(NOW - MINUTE).toISOString(), successorConversationId: null,
  }));
}

function seedSeats(revocations: ReturnType<typeof lineage>) {
  fs.writeFileSync(statePath("orchestrator-seats.json"), JSON.stringify({
    schemaVersion: 1, nextSeatEpoch: revocations.length + 2, seats: {}, pending: {}, history: [], revocations,
  }));
}

test("a long lineage closes the check alarm and lands the last worker and deferred ask once", async () => {
  const f = childFixture("long-lineage");
  const child = f.spawn({ title: "late predecessor result", turn: "terminal" });
  const successor = f.registry.ensureConversation("claude", path.join(f.dir, "successor.jsonl"), null);
  const revocations = lineage(f.project, 350);
  revocations[349]!.conversationId = f.seat.conversationId;
  seedSeats(revocations);
  importLegacyOrchestratorSeats();
  expect(orchestratorSeatStoreSignature()).toStartWith("sqlite:");
  f.seed({ seatEpoch: 351 });
  const rig = childRig(f, { seat: { conversationId: successor.id, seatEpoch: 351, path: null }, delivery: HELD });
  const accounting = new SeatTickAccounting(`${f.stateFile}.sqlite`, f.project);
  // An old installation already has tail tickets without a completed visit.
  const prior = accounting.owner(revocations[0]!.conversationId, 1);
  const pages = spyOn(f.registry, "pageSeatChildren");
  let tick = 0;
  let receipt: string | null = null;
  rig.deps.sources!.now = () => f.now + tick * MINUTE;
  rig.deps.sources!.workerAsks = async () => accounting.pendingOwners(1).length ? null
    : [{ id: "worker", key: "choice", label: "Choose the export format", sinceMs: NOW }];
  rig.deps.sources!.wakeState = async wake => wake.clientMessageId === receipt ? "landed" : "retained";
  const check = async () => {
    tick++;
    pages.mockClear();
    const record = await runSeatTickCheck(f.project, rig.deps);
    expect(pages.mock.calls.filter(call => !call[3]).length).toBeLessThanOrEqual(101);
    return record;
  };
  for (let n = 1; n <= 3; n++) {
    const record = await check();
    expect(record?.verdict).toBe("error");
    expect(record?.detail).toContain("discovery-incomplete");
    expect(record?.detail).toContain("lineage pages");
    if (n === 1) {
      expect(record?.detail).toContain("revocations");
      expect(accounting.row()?.ownerScan?.after).toBeTruthy();
      expect(accounting.get(prior.key)).toMatchObject({ discovered: true });
      expect(accounting.page("owner", 400)).toHaveLength(201);
    }
  }
  expect(rig.cards.some(({ card }) => card.kind === "check-errors" && card.state === "open")).toBe(true);
  expect(rig.sent).toHaveLength(0);
  let wake = await check();
  while (tick < 12 && wake?.verdict === "error" && wake.detail?.includes("discovery-incomplete")) wake = await check();
  expect(wake?.verdict).toBe("wake");
  expect(wake?.delivery?.outcome).toBe("held");
  expect(rig.sent[0]!.text).toContain(child.id);
  expect(rig.sent[0]!.text).toContain("Choose the export format");
  expect(rig.sent[0]!.text).not.toContain("discovery-incomplete");
  expect(f.row().childrenGap).toBeNull();
  expect(accounting.page("owner", 400)).toHaveLength(351);
  expect(rig.cards.some(({ card }) => card.kind === "check-errors" && card.state === "resolved")).toBe(true);
  await check();
  expect(f.acknowledged()).toEqual([]);
  expect(f.row().itemsShown ?? []).toEqual([]);
  receipt = wake!.delivery!.clientMessageId;
  await check();
  const shown = f.row().itemsShown;
  expect(shown?.length).toBeGreaterThan(0);
  await check();
  expect(f.row().itemsShown).toEqual(shown);
  expect(rig.sent).toHaveLength(1);
  expect(f.acknowledged()).toEqual([child.id]);
  pages.mockRestore();
}, 20_000);

test("a short damaged history page keeps its anchor until the missing edge can be read", async () => {
  const f = childFixture("history-gap");
  const workers = Array.from({ length: 21 }, (_, i) => f.spawn({ title: `worker ${i}`, turn: "terminal" }));
  f.seed();
  const accounting = new SeatTickAccounting(`${f.stateFile}.sqlite`, f.project);
  const owner = () => accounting.owner(f.seat.conversationId, f.seat.seatEpoch);
  const check = (n: number) => runSeatTickCheck(f.project, childRig(f, { now: f.now + n * MINUTE }).deps);
  await check(0);
  const anchor = owner().bootstrap!.after!;
  const read = f.registry.pageSeatChildren.bind(f.registry);
  const page = spyOn(f.registry, "pageSeatChildren").mockImplementation((parent, after, limit, keys) => {
    const result = read(parent, after, limit, keys)!;
    if (after?.key === anchor.key) {
      expect(result.complete).toBe(true);
      expect(result.keys).toHaveLength(1);
      delete result.file.lineageEdges[result.keys[0]!];
      result.evidenceGap = true;
    }
    return result;
  });
  await check(1);
  expect(f.row().childrenGap?.gap).toBe("discovery-incomplete");
  expect(owner().bootstrap?.after).toEqual(anchor);
  expect(accounting.page("child", 30)).toHaveLength(20);
  page.mockRestore();
  await check(2);
  expect(owner().bootstrap).toBeUndefined();
  expect(f.row().childrenGap).toBeNull();
  expect(accounting.page("child", 30)).toHaveLength(workers.length);
}, 20_000);

test("time cuts resume in a fresh process and alias changes invalidate partial and completed scans", async () => {
  const revocations = lineage("viewer", 210);
  revocations[0]!.project = "former";
  revocations[1]!.project = "earlier";
  seedSeats(revocations);
  const filename = statePath("accounting.sqlite");
  const accounting = new SeatTickAccounting(filename, "viewer");
  accounting.initialize(emptySeatTickState(), null);
  const source = () => orchestratorSeatRevocationSource("viewer");
  let checks = 0;
  expect(accounting.discoverRevokedOwners(source(), () => ++checks > 6)).toBe(true);
  expect(accounting.row()?.ownerScan?.after).toBe("5");
  const child = Bun.spawn([process.execPath, "-e", `
    const { SeatTickAccounting } = await import(${JSON.stringify(path.join(import.meta.dir, "seatTickAccounting.ts"))});
    const { orchestratorSeatRevocationSource } = await import("./src/lib/orchestrator/seats.ts");
    const accounting = new SeatTickAccounting(${JSON.stringify(filename)}, "viewer");
    accounting.discoverRevokedOwners(orchestratorSeatRevocationSource("viewer"), () => false);
  `], { stdout: "pipe", stderr: "pipe" });
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()]);
  if (code !== 0) throw new Error(error);
  expect(accounting.row()?.ownerScan?.after).toBe("205");
  const signature = orchestratorSeatStoreSignature();
  for (const [index, alias] of ["former", "earlier"].entries()) {
    expect(persistProjectAliases([{ source: alias, target: "viewer", displayName: "Project" }])).toBe(true);
    expect(orchestratorSeatStoreSignature()).toBe(signature);
    const scan = () => accounting.discoverRevokedOwners(source(), () => false);
    expect(scan()).toBe(true);
    expect(accounting.page("owner", 1)[0]).toMatchObject({ epoch: 1 });
    expect(scan()).toBe(false);
    expect(scan()).toBe(false);
    expect(accounting.page("owner", 300)).toHaveLength(209 + index);
    expect(accounting.page("owner-poll", 300)).toHaveLength(209 + index);
  }
}, 20_000);

test("SQLite continuation crosses an append and revisits a changed prefix", () => {
  const revocations = lineage("viewer", 210);
  revocations[0]!.project = "other";
  seedSeats(revocations);
  importLegacyOrchestratorSeats();
  const accounting = new SeatTickAccounting(statePath("accounting.sqlite"), "viewer");
  accounting.initialize(emptySeatTickState(), null);
  const scan = () => accounting.discoverRevokedOwners(orchestratorSeatRevocationSource("viewer"), () => false);
  expect(scan()).toBe(true);
  expect(accounting.page("owner", 300)).toHaveLength(199);
  mutateOrchestratorSeatStore(file => {
    file.revocations.push(lineage("viewer", 211)[210]!);
    return { write: true, result: undefined };
  });
  expect(scan()).toBe(false);
  expect(accounting.page("owner", 300)).toHaveLength(210);
  mutateOrchestratorSeatStore(file => {
    file.revocations[0]!.project = "viewer";
    return { write: true, result: undefined };
  });
  expect(scan()).toBe(true);
  expect(accounting.page("owner", 1)[0]).toMatchObject({ epoch: 1 });
  expect(scan()).toBe(false);
  expect(accounting.page("owner-poll", 300)).toHaveLength(211);
});

test("finishing discovery leaves an unplaced worker unknown", async () => {
  const f = childFixture("discovery-unplaced");
  f.spawn({ title: "waiting for placement", engine: "copilot", unreconciled: true, completedReceipt: true });
  f.seed();
  const rig = childRig(f);
  const result = await runSeatTickCheck(f.project, rig.deps);
  expect(result?.detail).toContain("child-unplaced");
  expect(rig.sent).toEqual([]);
  expect(f.acknowledged()).toEqual([]);
});

test("a revocation revision race cannot certify or import a stale page", () => {
  seedSeats(lineage("viewer", 4));
  importLegacyOrchestratorSeats();
  const accounting = new SeatTickAccounting(statePath("accounting.sqlite"), "viewer");
  accounting.initialize(emptySeatTickState(), null);
  const source = orchestratorSeatRevocationSource("viewer");
  const raced = { ...source, page: (...args: Parameters<typeof source.page>) => {
    const page = source.page(...args);
    mutateOrchestratorSeatStore(file => {
      file.revocations[0]!.project = "other";
      return { write: true, result: undefined };
    });
    return page;
  } };
  expect(accounting.discoverRevokedOwners(raced, () => false)).toBe(true);
  expect(accounting.row()?.ownerScan).toBeUndefined();
  expect(accounting.page("owner", 10)).toEqual([]);
  expect(accounting.discoverRevokedOwners(source, () => false)).toBe(false);
  expect(accounting.page("owner", 10)).toHaveLength(3);
});

test("a failed predecessor read preserves earlier pages and rotates behind a healthy peer", async () => {
  const f = childFixture("predecessor-retry");
  const retired = lineage(f.project, 3);
  seedSeats(retired);
  f.seed();
  const accounting = new SeatTickAccounting(`${f.stateFile}.sqlite`, f.project);
  const read = f.registry.pageSeatChildren.bind(f.registry);
  const visited: string[] = [];
  const page = spyOn(f.registry, "pageSeatChildren").mockImplementation((parent, after, limit, keys) => {
    if (parent !== f.seat.conversationId) visited.push(parent);
    if (parent === retired[1]!.conversationId) throw new Error("unavailable lineage");
    return read(parent, after, limit, keys);
  });
  const first = await runSeatTickCheck(f.project, childRig(f).deps);
  expect(first?.detail).toContain("registry-unreadable");
  expect(accounting.pendingOwners(5)).toHaveLength(2);
  const second = await runSeatTickCheck(f.project, childRig(f, { now: f.now + MINUTE }).deps);
  expect(second?.detail).toContain("registry-unreadable");
  expect(visited).toEqual([0, 1, 2, 1].map(i => retired[i]!.conversationId));
  page.mockRestore();
  const third = await runSeatTickCheck(f.project, childRig(f, { now: f.now + 2 * MINUTE }).deps);
  expect(third?.verdict).toBe("quiet");
  expect(accounting.pendingOwners(5)).toHaveLength(0);
});
