import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";

// Isolate before importing anything that resolves state.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-owner-seat-projects-"));
const previous = { ...process.env };
process.env.LLV_STATE_DIR = path.join(root, "state");
process.env.XDG_CONFIG_HOME = path.join(root, "config");

const { ownerSeatProjects } = await import("./ownerSeatProjects");
const { legatusProjectKey } = await import("@/lib/projects/serviceProject");
type Seat = import("@/lib/orchestrator/seats").OrchestratorSeat;

afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
  Object.assign(process.env, previous);
  fs.rmSync(root, { recursive: true, force: true });
});

const seat = (project: string, conversationId: string) => ({ project, conversationId }) as unknown as Seat;
const catalog = {
  lastCompletedCatalog: () => ({ files: [], projectCatalog: [
    { project: "project-b", displayName: "Atlas Compose", projectRoot: path.join(root, "work", "atlas-compose") },
    { project: "project-a", displayName: "Beacon", projectRoot: path.join(root, "work", "beacon") },
  ] }),
};

test("lists every designated seat with its key, name, folder and conversation, sorted by name", () => {
  const rows = ownerSeatProjects({ seats: () => [seat("project-a", "conversation_beacon"), seat("project-b", "conversation_atlas")], directory: catalog });
  expect(rows).toEqual([
    { project: "project-b", name: "Atlas Compose", folder: "atlas-compose", seat_conversation_id: "conversation_atlas" },
    { project: "project-a", name: "Beacon", folder: "beacon", seat_conversation_id: "conversation_beacon" },
  ]);
});

test("leaves out the Legatus service seat and lists a project once", () => {
  const rows = ownerSeatProjects({ seats: () => [seat(legatusProjectKey("fixture-install"), "conversation_legatus"),
    seat("project-a", "conversation_beacon"), seat("project-a", "conversation_beacon_again")], directory: catalog });
  expect(rows.map(row => [row.project, row.seat_conversation_id])).toEqual([["project-a", "conversation_beacon"]]);
});

test("an unreadable seat store gives an empty list instead of failing the owner turn", () => {
  expect(ownerSeatProjects({ seats: () => { throw new Error("seat store unavailable"); }, directory: catalog })).toEqual([]);
  expect(ownerSeatProjects({ seats: () => [], directory: catalog })).toEqual([]);
});
