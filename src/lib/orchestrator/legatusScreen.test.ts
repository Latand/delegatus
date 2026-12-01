import { expect, test } from "bun:test";

import type { LinkedContext } from "@/lib/links/linked";

import { legatusScreenRead, type LegatusScreenSources } from "./legatusScreen";
import type { OrchestratorSeat } from "./seatRecords";

/*
 * The Legatus screen's read (docs/design/legatus/build-plan.md, slice 4): the
 * Legatus seat, one card per orchestrator seat here and on linked machines,
 * filtered by the caller's workspace reach. Sources are injected, so the test
 * names every seat and every peer row it reads.
 */

const LEGATUS = "legatus:install-1";
const seat = (project: string, over: Partial<OrchestratorSeat> = {}): OrchestratorSeat => ({
  project, seatEpoch: 1, conversationId: `conversation_${project}`, path: `/sessions/${project}.jsonl`, engine: "codex", model: "gpt-6.2-sol",
  designatedAt: "2026-12-01T10:00:00.000Z", ...over,
}) as OrchestratorSeat;
const context: LinkedContext = {
  self: { id: "install-1", prefix: "i1" },
  all: new Set(["repo-shared", "repo-private"]),
  links: [],
  labels: new Map(),
};
const peerRow = (project: string, install: string, peer: string, over: Record<string, unknown> = {}) => ({
  k: `peer-${project}`, p: project, t: "orchestrator", e: "claude", m: "opus", st: "working" as const, seat: 1 as const, at: 1,
  peer, install, stale: false, asOf: 1, ...over,
});

function sources(over: Partial<LegatusScreenSources> = {}): LegatusScreenSources {
  return {
    legatusProject: () => LEGATUS,
    seatFor: (project) => ({ active: project === LEGATUS ? seat(LEGATUS, { engine: "codex" }) : null, pending: null }),
    seats: () => [seat(LEGATUS), seat("repo-ledger"), seat("repo-private")],
    linked: () => context,
    remoteSeats: (project) => project === "repo-shared"
      ? [peerRow("repo-shared", "install-pc", "PC"), peerRow("repo-shared", "install-staging", "staging", { st: "waiting", stale: true })]
      : [peerRow("repo-private", "install-pc", "PC")],
    peerUrls: () => new Map([["install-pc", "https://pc.example.test/"]]),
    machineWorkers: () => ({ running: 14, limit: 30 }),
    ...over,
  };
}

test("the owner reads the Legatus seat and every orchestrator here and on linked machines, Legatus's own seat excluded", () => {
  const read = legatusScreenRead(() => true, true, sources());
  expect(read.project).toBe(LEGATUS);
  expect(read.seat).toMatchObject({ conversationId: `conversation_${LEGATUS}`, engine: "codex" });
  expect(read.pending).toBe(false);
  expect(read.owner).toBe(true);
  expect(read.workers).toEqual({ running: 14, limit: 30 });
  expect(read.orchestrators.map((card) => [card.project, card.remote, card.machine])).toEqual([
    ["repo-ledger", false, null],
    ["repo-private", false, null],
    ["repo-private", true, "PC"],
    ["repo-shared", true, "PC"],
    ["repo-shared", true, "staging"],
  ]);
  /* A remote card carries its machine's address when this machine dials it, and its state as published. */
  const staging = read.orchestrators.find((card) => card.machine === "staging")!;
  expect(staging).toMatchObject({ state: "waiting", stale: true, url: null, conversationId: null });
  expect(read.orchestrators.find((card) => card.machine === "PC" && card.project === "repo-shared")!.url).toBe("https://pc.example.test/");
});

test("a member reads only the projects in reach, local and remote, without the peers' addresses or the Legatus seat", () => {
  const reach = (project: string) => project === "repo-shared" || project === "repo-ledger";
  const read = legatusScreenRead(reach, false, sources());
  expect(read.orchestrators.map((card) => `${card.project}@${card.machine ?? "here"}`)).toEqual(["repo-ledger@here", "repo-shared@PC", "repo-shared@staging"]);
  expect(read.orchestrators.every((card) => !("url" in card))).toBe(true);
  /* The machine's worker count is the owner's. */
  expect(read.workers).toBeNull();
  /* The service project is not in the member's reach, and the read says the caller is no owner,
     so the screen names the owner instead of claiming Legatus is stopped. */
  expect(read.seat).toBeNull();
  expect(read.pending).toBe(false);
  expect(read.owner).toBe(false);
});

test("not started: no seat, no designation under way; a pending designation reads as starting", () => {
  const none = legatusScreenRead(() => true, true, sources({ seatFor: () => ({ active: null, pending: null }) }));
  expect(none).toMatchObject({ project: LEGATUS, seat: null, pending: false });
  const starting = legatusScreenRead(() => true, true, sources({ seatFor: () => ({ active: null, pending: seat(LEGATUS) }) }));
  expect(starting).toMatchObject({ seat: null, pending: true });
  /* A worker count that cannot be read leaves the fact out; the screen still answers. */
  expect(legatusScreenRead(() => true, true, sources({ machineWorkers: () => { throw new Error("registry busy"); } })).workers).toBeNull();
});

test("an installation with no identity yet has no Legatus project, and still lists its orchestrators", () => {
  const read = legatusScreenRead(() => true, true, sources({ legatusProject: () => null, seats: () => [seat("repo-ledger")], linked: () => ({ ...context, all: new Set() }) }));
  expect(read).toMatchObject({ project: null, seat: null, pending: false });
  expect(read.orchestrators.map((card) => card.project)).toEqual(["repo-ledger"]);
});
