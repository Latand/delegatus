import { expect, spyOn, test } from "bun:test";

import { projectDeletionMembershipMatches } from "./membership";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { createManualProject, projectCurationSnapshot, setProjectCrown } from "@/lib/projects/curation";
import { GET } from "../../conversations/route";
import { resetFilesRouteCacheForTests } from "@/lib/scanner/scanCache";
import { loadProjectConversations } from "@/components/ProjectTrash";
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

function preview(project: string) {
  return loadProjectConversations(project, url => GET(new NextRequest(new URL(url, "http://localhost"))));
}

async function submit(project: string, paths: string[] = [], origin = "http://localhost", plan?: Awaited<ReturnType<typeof preview>>) {
  const proposal = plan ?? await preview(project);
  return POST(new NextRequest("http://localhost/api/log/project-delete", {
    method: "POST", headers: { origin, host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ project, ...proposal, paths }),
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
  const { procBackend } = await import("@/lib/proc");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "active-"));
  const created = createManualProject("Garden", root);
  if (!created.ok) throw new Error(created.code);
  const probe = spyOn(procBackend, "listProcesses").mockReturnValue([{ pid: 123, argv: ["claude"], cwd: root, tty: 1 }]);
  try {
    const response = await submit(created.entry.project);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "PROJECT_ACTIVE" });
    expect(projectCurationSnapshot().manualProjects).toContainEqual(created.entry);
  } finally { probe.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); }
});

async function withGarden(run: (fixture: { project: string; garden: string; dir: string; write(id: string, name?: string): string }) => Promise<void>) {
  resetFilesRouteCacheForTests();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proposal-"));
  const home = process.env.LLV_CLAUDE_HOME;
  const dir = path.join(root, "logs", "projects", "garden");
  process.env.LLV_CLAUDE_HOME = path.join(root, "logs");
  fs.mkdirSync(dir, { recursive: true });
  const garden = path.join(root, "garden");
  try {
    const created = createManualProject("Garden", garden, new Set(), { createMissingRoot: true });
    if (!created.ok) throw new Error(created.code);
    const write = (id: string, name = id) => {
      const file = path.join(dir, name + ".jsonl");
      fs.writeFileSync(file, JSON.stringify({ type: "user", cwd: garden, sessionId: id,
        timestamp: "2026-02-01T10:00:00Z", message: { role: "user", content: "Water the plants" } }) + "\n");
      fs.utimesSync(file, 1_770_000_000, 1_770_000_000);
      return file;
    };
    await run({ project: created.entry.project, garden, dir, write });
  } finally {
    if (home === undefined) delete process.env.LLV_CLAUDE_HOME;
    else process.env.LLV_CLAUDE_HOME = home;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a stale empty proposal cannot remove a new registration at the same path", () => withGarden(async ({ project, garden }) => {
  const stale = await preview(project);
  expect((await submit(project)).status).toBe(200);
  const next = createManualProject("Spring", garden);
  if (!next.ok) throw new Error(next.code);
  expect((await submit(project, [], undefined, stale)).status).toBe(409);
  expect(projectCurationSnapshot().manualProjects).toContainEqual(next.entry);
}));

test("a newly joined alias invalidates a proposal even without new conversations", () => withGarden(async ({ project }) => {
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  const stale = await preview(project);
  expect(persistProjectAliases([{ source: project + "-old", target: project, displayName: "Garden" }])).toBe(true);
  expect((await submit(project, [], undefined, stale)).status).toBe(409);
  expect(projectCurationSnapshot().manualProjects.some(row => row.project === project)).toBe(true);
}));

test("alias transcripts count once and the canonical proposal removes both registrations", () => withGarden(async ({ project, garden, write }) => {
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  const file = write("one");
  const second = createManualProject("Spring", path.join(garden, "new"), new Set(), { createMissingRoot: true });
  if (!second.ok) throw new Error(second.code);
  const target = second.entry.project;
  expect(persistProjectAliases([{ source: project, target, displayName: "Spring" }])).toBe(true);
  const proposal = await preview(target);
  expect(proposal.paths).toEqual([file]);
  expect((await submit(target, proposal.paths, undefined, proposal)).status).toBe(200);
  expect(fs.existsSync(file)).toBe(false);
  expect(projectCurationSnapshot().manualProjects.some(row => [project, target].includes(row.project))).toBe(false);
}));

for (const mode of ["replacement", "rename", "arrival", "active", "access", "registration"] as const) {
  test("stale conversation proposal preserves files and registration on " + mode, () => withGarden(async ({ project, garden, write }) => {
    const fsp = (await import("node:fs/promises")).default;
    const { procBackend } = await import("@/lib/proc");
    const file = write("one");
    const plan = await preview(project);
    expect(plan.paths).toEqual([file]);
    const replace = () => {
      fs.unlinkSync(file);
      write("two", "one");
    };
    if (mode === "replacement") replace();
    const scope = await import("@/lib/team/workspaceRoute");
    const { workspaceScope } = await import("@/lib/team/workspaceAccess");
    const { teamStore } = await import("@/lib/team/store");
    const { projectRemoval } = await import("@/lib/projects/curation");
    const rename = fsp.rename;
    let staged = false;
    const processes = spyOn(procBackend, "listProcesses").mockImplementation(() =>
      staged && mode === "active" ? [{ pid: 991, argv: ["claude"], cwd: garden, tty: 0 }] : []);
    const access = spyOn(scope, "requestWorkspaceScope").mockImplementation(() =>
      staged && mode === "access" ? workspaceScope(teamStore(), "") : null);
    const probe = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      if (from === file) {
        staged = true;
        if (mode === "arrival") write("new");
        if (mode === "registration") {
          expect(projectRemoval([project]).commit()).toBe(true);
          expect(createManualProject("Spring", garden).ok).toBe(true);
        }
        if (mode === "rename") replace();
      }
      return rename(from, to);
    });
    try {
      const response = await submit(project, plan.paths, undefined, plan);
      if (mode !== "replacement") expect(staged).toBe(true);
      expect(response.status).toBe(mode === "access" ? 403 : 409);
      const code = mode === "access" ? "workspace_forbidden" : mode === "active" ? "PROJECT_ACTIVE" : "PROJECT_CHANGED";
      expect(await response.json()).toMatchObject({ code });
      expect(JSON.parse(fs.readFileSync(file, "utf8")).sessionId).toBe(mode === "replacement" || mode === "rename" ? "two" : "one");
      if (mode === "arrival") expect(fs.existsSync(path.join(path.dirname(file), "new.jsonl"))).toBe(true);
      expect(projectCurationSnapshot().manualProjects.some(row => row.project === project)).toBe(true);
    } finally { probe.mockRestore(); processes.mockRestore(); access.mockRestore(); }
  }));
}

test("an ACP launch before the first transcript keeps the registration", () => withGarden(async ({ project, garden }) => {
  const { procBackend } = await import("@/lib/proc");
  const probe = spyOn(procBackend, "listProcesses").mockReturnValue([{ pid: 991, argv: ["copilot", "--acp"], cwd: garden, tty: 0 }]);
  try {
    const response = await submit(project);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "PROJECT_ACTIVE" });
    expect(projectCurationSnapshot().manualProjects.some(row => row.project === project)).toBe(true);
  } finally { probe.mockRestore(); }
}));

test("a companion folder can contain unrelated drafts and an empty project", () => withGarden(async ({ project, dir, write }) => {
  const file = write("one");
  const drafts = path.join(dir, "one", "drafts");
  const folder = path.join(drafts, "other");
  const other = createManualProject("Other", folder, new Set(), { createMissingRoot: true });
  expect(other.ok).toBe(true);
  fs.writeFileSync(path.join(drafts, "draft.md"), "keep");
  expect((await submit(project, [file])).status).toBe(200);
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.existsSync(folder)).toBe(true);
  expect(fs.readFileSync(path.join(drafts, "draft.md"), "utf8")).toBe("keep");
}));

test("recreation clears inherited archive and name settings", () => withGarden(async ({ project, garden }) => {
  const { setProjectPresentation, projectPresentation, projectPresentationSnapshot } = await import("@/lib/projects/presentation");
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  await setProjectPresentation(project, { name: "Old", archived: true }, "owner");
  const target = project + "-new";
  expect(persistProjectAliases([{ source: project, target, displayName: "Garden" }])).toBe(true);
  expect(projectPresentation(target).archived?.value).toBe(true);
  expect((await submit(target)).status).toBe(200);
  expect(createManualProject("Spring", garden).ok).toBe(true);
  expect(projectPresentation(project)).toEqual({});
  expect(projectPresentationSnapshot()[target]).toBeUndefined();
  const { GET: files } = await import("../../files/route");
  const refreshed = await (await files(new Request("http://localhost/api/files"))).json();
  expect(refreshed.archivedProjects ?? []).not.toContain(target);
  expect(refreshed.projectDisplayNames[target]).toBe("Spring");
  expect(refreshed.projectCatalog).toContainEqual(expect.objectContaining({ project: target, displayName: "Spring" }));
}));
