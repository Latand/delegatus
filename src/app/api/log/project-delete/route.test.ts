import { expect, spyOn, test } from "bun:test";

import { projectDeletionMembershipMatches } from "./membership";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { createManualProject, projectCurationSnapshot, setProjectCrown } from "@/lib/projects/curation";
import { POST } from "./route";

test("project deletion rejects membership added after the client catalog snapshot", () => {
  const expected = new Set(["/sessions/one.jsonl", "/sessions/two.jsonl"]);

  expect(projectDeletionMembershipMatches(expected, [
    { path: "/sessions/one.jsonl" },
    { path: "/sessions/two.jsonl" },
  ])).toBe(true);
  expect(projectDeletionMembershipMatches(expected, [
    { path: "/sessions/one.jsonl" },
    { path: "/sessions/two.jsonl" },
    { path: "/sessions/new-running.jsonl" },
  ])).toBe(false);
});

function submit(project: string, paths: string[] = [], origin = "http://localhost") {
  return POST(new NextRequest("http://localhost/api/log/project-delete", {
    method: "POST", headers: { origin, host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ project, paths }),
  }));
}

test("a created project without conversations leaves the list and keeps its folder", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "garden-"));
  try {
    fs.writeFileSync(path.join(root, "notes"), "keep");
    const created = createManualProject("Garden", root);
    if (!created.ok) throw new Error(created.code);
    const { project } = created.entry;
    setProjectCrown(project, true);
    expect((await submit(project, [], "https://other.invalid")).status).toBe(403);
    expect(projectCurationSnapshot().manualProjects).toContainEqual(created.entry);
    expect((await submit(project)).status).toBe(200);
    expect(projectCurationSnapshot().manualProjects).not.toContainEqual(created.entry);
    expect(projectCurationSnapshot().crowned).not.toContain(project);
    expect(fs.readFileSync(path.join(root, "notes"), "utf8")).toBe("keep");
    expect(createManualProject("Garden", root).ok).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the canonical key removes all registrations and their own name reservations", async () => {
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  const { reserveProjectStartName } = await import("@/lib/projects/curation");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aliases-"));
  const nameReservation = { scope: "solo", key: "garden" };
  try {
    const first = createManualProject("Garden", root, new Set(), {
      projectStart: { id: "first", assertCurrent() {}, nameReservation },
    });
    const second = createManualProject("Second", path.join(root, "sub"), new Set(), { createMissingRoot: true });
    if (!first.ok || !second.ok) throw new Error("creation failed");
    const source = first.entry.project, target = second.entry.project;
    expect(persistProjectAliases([{ source, target, displayName: "Garden" }])).toBe(true);
    setProjectCrown(source, true);
    expect((await submit(target)).status).toBe(200);
    expect(projectCurationSnapshot().manualProjects.some(row => [source, target].includes(row.project))).toBe(false);
    expect(projectCurationSnapshot().crowned).not.toContain(source);
    expect(reserveProjectStartName({ ...nameReservation, project: source, operationId: "next", assertCurrent() {} })).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("an active or pending orchestrator keeps its registration and seat", async () => {
  const { productionShapedSeatRecord, syntheticSeatProject } = await import("@/lib/orchestrator/seatStore.fixture");
  const { clearStoredSeatRecord, writeStoredSeatRecord } = await import("@/lib/orchestrator/seatStoreFixture");
  const { orchestratorSeatSlotFor } = await import("@/lib/orchestrator/seats");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-"));
  try {
    const created = createManualProject("Garden", root);
    if (!created.ok) throw new Error(created.code);
    const { project } = created.entry;
    const record = productionShapedSeatRecord();
    for (const kind of ["seats", "pending"] as const) {
      const row = (record[kind] as Record<string, object>)[syntheticSeatProject(1)]!;
      writeStoredSeatRecord({ schemaVersion: 1, nextSeatEpoch: 1200, [kind]: { [project]: { ...row, project } } });
      const slot = kind === "seats" ? "active" : "pending";
      expect(orchestratorSeatSlotFor(project)[slot]).toBeTruthy();
      const response = await submit(project);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "PROJECT_SEAT" });
      expect(orchestratorSeatSlotFor(project)[slot]).toBeTruthy();
      expect(projectCurationSnapshot().manualProjects).toContainEqual(created.entry);
    }
  } finally { clearStoredSeatRecord(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a conversation arriving during validation prevents removal, and a store failure leaves a retryable project", async () => {
  const scanner = await import("@/lib/scanner");
  const { setLegacyDocumentWriteHookForTests } = await import("@/lib/state/legacyDocumentStore");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-"));
  const home = process.env.LLV_CLAUDE_HOME;
  const dir = path.join(root, "logs", "projects", "garden");
  process.env.LLV_CLAUDE_HOME = path.join(root, "logs");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "note.jsonl");
  const garden = path.join(root, "garden");
  const created = createManualProject("Garden", garden, new Set(), { createMissingRoot: true });
  if (!created.ok) throw new Error(created.code);
  const { project } = created.entry;
  const original = scanner.listFiles;
  const probe = spyOn(scanner, "listFiles").mockImplementationOnce(async options => {
    const rows = await original(options);
    fs.writeFileSync(file, JSON.stringify({ type: "user", cwd: garden, sessionId: "note",
      timestamp: "2026-02-01T10:00:00Z", message: { role: "user", content: "Water the plants" } }) + "\n");
    fs.utimesSync(file, 1_770_000_000, 1_770_000_000);
    return rows;
  });
  try {
    expect((await submit(project)).status).toBe(409);
    expect(fs.existsSync(file)).toBe(true);
    expect(projectCurationSnapshot().manualProjects).toContainEqual(created.entry);
    expect((await submit(project, [path.join(root, "foreign")])).status).toBe(409);
    expect(fs.existsSync(file)).toBe(true);
    let atWrite: boolean | undefined;
    setLegacyDocumentWriteHookForTests(collection => {
      if (collection === "project_curation") {
        atWrite = fs.existsSync(file);
        throw new Error("storage unavailable");
      }
    });
    expect((await submit(project, [file])).status).toBe(500);
    expect(atWrite).toBe(false);
    expect(projectCurationSnapshot().manualProjects).toContainEqual(created.entry);
    setLegacyDocumentWriteHookForTests(null);
    expect((await submit(project)).status).toBe(200);
    expect(fs.existsSync(garden)).toBe(true);
    expect(projectCurationSnapshot().manualProjects).not.toContainEqual(created.entry);
  } finally {
    probe.mockRestore();
    setLegacyDocumentWriteHookForTests(null);
    if (home === undefined) delete process.env.LLV_CLAUDE_HOME;
    else process.env.LLV_CLAUDE_HOME = home;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an agent in the folder blocks removal even before its first transcript", async () => {
  const processes = await import("@/lib/scanner/process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "active-"));
  const created = createManualProject("Garden", root);
  if (!created.ok) throw new Error(created.code);
  const probe = spyOn(processes, "agentProcesses").mockReturnValue([{ pid: 123, engine: "claude", argv: ["claude"], cwd: root, tty: 1 }]);
  try {
    const response = await submit(created.entry.project);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "PROJECT_ACTIVE" });
    expect(projectCurationSnapshot().manualProjects).toContainEqual(created.entry);
  } finally { probe.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); }
});
