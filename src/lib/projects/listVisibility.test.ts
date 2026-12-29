import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { orchestratorAlertCardText } from "@/lib/monitor/cards";
import { ownerRunRoot } from "@/lib/externalRelay/runDirectory";
import { buildProjectSummaries } from "@/components/projectModel";
import { catalogEntryToFileEntry, paginateConversationCatalog } from "@/lib/scanner/conversationCatalog";
import { discoverFilesWithProjectCatalog } from "@/lib/scanner/discover";
import { projectCatalogSnapshotFromRaw } from "@/lib/scanner/projectCatalog";
import { directoryProjectId, projectIdentityFromRepositoryRoot } from "./identity";
import { projectListOmission, projectServiceRoots, retainOwnedProjects, seatKeepsProject } from "./listVisibility";

test("service roots respect boundaries, plain folders and remote-less repositories", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "locations-"));
  try {
    const cache = path.join(base, "cache");
    const state = path.join(base, "data");
    const tmp = path.join(base, "temporary");
    const roots = { data: [state, cache], temporary: [tmp], internal: [] };
    const classify = (folder: string) => projectListOmission(directoryProjectId(folder), folder, roots);
    for (const root of [tmp, state, cache]) {
      const plain = path.join(root, "unusual");
      fs.mkdirSync(plain, { recursive: true });
      fs.writeFileSync(path.join(plain, "notes"), "kept");
      expect(classify(plain)).toBe("service");
      expect(classify(root)).toBe("service");
      expect(classify(root + "-old")).toBe("missing");
    }
    const real = path.join(base, "cache-old", "relay-runs", "cwd");
    fs.mkdirSync(real, { recursive: true });
    expect(classify(real)).toBeUndefined();
    for (let i = 0; i < 14; i++) {
      const repo = path.join(i % 2 ? state : cache, `experiment-${i}`);
      fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
      fs.writeFileSync(path.join(repo, ".git", "config"), "[core]\n");
      const project = projectIdentityFromRepositoryRoot(repo)!.project;
      const classifyRepo = () => projectListOmission(project, repo, roots);
      expect(classifyRepo()).toBeUndefined();
      fs.renameSync(repo, repo + "-away");
      expect(classifyRepo()).toBe("missing");
      fs.renameSync(repo + "-away", repo);
      expect(classifyRepo()).toBeUndefined();
    }
  } finally { fs.rmSync(base, { recursive: true }); }
});

test.each(["missing", "service"] as const)("%s membership follows ownership without dropping history", listOmission => {
  const project = "garden";
  const catalog = [{ project, smt: 100, conversations: 1, listOmission }];
  const canonical = (key: string) => key === "old" ? project : key;
  const listed = (owners: string[] | null, status: "assigned" | "done", state: "running" | "completed" | "closed") => {
    const result = retainOwnedProjects(catalog, owners, [{ project: "old", status, text: "Review" }], [{ project, state }], canonical);
    expect(result).toHaveLength(1);
    const summaries = buildProjectSummaries([], 200, [], result);
    if (summaries.length) expect(!!summaries[0]?.folderMissing).toBe(listOmission === "missing");
    return summaries.length;
  };
  expect(listed([], "assigned", "closed")).toBe(1);
  expect(listed([], "done", "closed")).toBe(0);
  expect(listed([], "done", "completed")).toBe(0);
  expect(listed([], "done", "running")).toBe(1);
  expect(listed([project], "done", "closed")).toBe(1);
  expect(listed(null, "done", "closed")).toBe(1);
});

test.each(["repository", "directory"])("a warm scan rechecks the %s while the transcript stays unchanged", async kind => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "warm-")));
  const sessions = path.join(base, "sessions");
  const repo = path.join(base, "orchard");
  const old = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(base, "state");
  try {
    fs.mkdirSync(sessions);
    fs.mkdirSync(repo);
    if (kind === "repository") {
      fs.mkdirSync(path.join(repo, ".git"));
      fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
      fs.writeFileSync(path.join(repo, ".git", "config"), "[core]\n");
    }
    const project = kind === "repository" ? projectIdentityFromRepositoryRoot(repo)!.project : directoryProjectId(repo);
    const alert = orchestratorAlertCardText("Waiting for assignment", "2026-01-01T10:00:00Z");
    const cards = [{ project, status: "inbox" as const, text: alert }];
    const transcript = path.join(sessions, "orchard.jsonl");
    const bytes = JSON.stringify({ type: "session_meta", payload: { cwd: repo } }) + "\n";
    fs.writeFileSync(transcript, bytes);
    const scan = async (missing: boolean) => {
      const { projectCatalog, files } = await discoverFilesWithProjectCatalog([["codex-sessions", sessions]]);
      expect(projectCatalog[0]?.project).toBe(project);
      if (kind === "repository") expect(projectCatalog[0]?.projectRoot).toBe(repo);
      const owned = retainOwnedProjects(projectCatalog, [project], cards, [], key => key);
      const listed = buildProjectSummaries(files, 100, [], owned);
      expect(listed.map(row => row.project)).toEqual([project]);
      expect(!!listed[0]?.folderMissing).toBe(missing);
      if (missing) {
        expect(projectCatalog[0]?.listOmission).toBe("missing");
        const unowned = retainOwnedProjects(projectCatalog, [], cards, [], key => key);
        expect(buildProjectSummaries(files, 100, [], unowned)).toEqual([]);
        expect(cards[0]?.text).toBe(alert);
      }
      expect(fs.readFileSync(transcript, "utf8")).toBe(bytes);
    };
    await scan(false);
    fs.renameSync(repo, repo + "-away");
    await scan(true);
    fs.renameSync(repo + "-away", repo);
    await scan(false);
  } finally {
    closeAgentRegistryForTests();
    if (old === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = old;
    fs.rmSync(base, { recursive: true });
  }
});

test("old and fresh service conversations remain searchable and open by path without restoring a row", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-"));
  const sessions = path.join(base, "sessions");
  fs.mkdirSync(sessions);
  const old = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(base, "state");
  try {
    const raw = [path.join(process.env.LLV_STATE_DIR, "scratch", "stage"), fs.mkdtempSync(path.join(base, "helper-")),
      path.join(ownerRunRoot(), "run")].map((cwd, index) => {
      const file = path.join(sessions, `session-${index}.jsonl`);
      fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { cwd } }) + "\n");
      return { rootName: "codex-sessions" as const, root: sessions, path: file, st: fs.statSync(file) };
    });
    await projectCatalogSnapshotFromRaw(raw.slice(0, 1));
    const scan = await projectCatalogSnapshotFromRaw(raw);
    const discovered = await discoverFilesWithProjectCatalog([["codex-sessions", sessions]]);
    expect(discovered.projectCatalog.map(row => row.listOmission).sort()).toEqual(["internal", "internal", "service"]);
    const matches = paginateConversationCatalog(scan.conversationCatalog, { query: "session" });
    expect(matches.total).toBe(3);
    const files = matches.items.map(item => catalogEntryToFileEntry(item, 1000));
    expect(files.map(file => file.path).sort()).toEqual(raw.map(entry => entry.path));
    expect(buildProjectSummaries(files, 100, [], discovered.projectCatalog)).toEqual([]);
  } finally {
    closeAgentRegistryForTests();
    if (old === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = old;
    fs.rmSync(base, { recursive: true });
  }
});

test("internal scratch, cache and relay runs stay out even with a probe task", () => {
  const roots = projectServiceRoots();
  for (const root of [path.join(process.env.LLV_STATE_DIR!, "scratch"), ownerRunRoot(), path.dirname(ownerRunRoot())]) {
    const folder = path.join(root, "probe");
    const project = directoryProjectId(folder);
    const listOmission = projectListOmission(project, folder, roots);
    expect(listOmission).toBe("internal");
    const rows = retainOwnedProjects([{ project, listOmission, conversations: 1, smt: 0 }], [],
      [{ project, status: "inbox", text: "Review" }], [], key => key);
    expect(buildProjectSummaries([], 1, [], rows)).toEqual([]);
  }
});

test("monitor cards alone do not retain a row, a designated seat does", () => {
  const project = "garden";
  const rows = [{ project, listOmission: "missing" as const, conversations: 1, smt: 0 }];
  const alert = orchestratorAlertCardText("Waiting for assignment", "2026-01-01T10:00:00Z");
  const task = { project, status: "inbox" as const, text: "Check the report" };
  const cards = [{ ...task, details: "monitor-fact: one" }, { ...task, text: alert }, { ...task, details: alert }];
  const saved = structuredClone(cards);
  expect(retainOwnedProjects(rows, [], cards, [], key => key)[0]?.listOmission).toBe("missing");
  expect(retainOwnedProjects(rows, [project], cards, [], key => key)[0]?.folderMissing).toBe(true);
  expect(retainOwnedProjects(rows, [], [...cards, task], [], key => key)[0]?.folderMissing).toBe(true);
  expect(cards).toEqual(saved);
});

test("tasks under old keys retain only the canonical repository", async () => {
  const { consolidateProjectCatalogByRepository } = await import("@/app/api/files/response");
  const target = "repo-" + "c".repeat(32);
  const old = ["a", "b"].map(letter => "dir-" + letter.repeat(32));
  const aliases = Object.fromEntries(old.map(key => [key, target]));
  const rows = [...old, target].map(project => ({ project, listOmission: "missing" as const, conversations: 1, smt: 0 }));
  const consolidated = consolidateProjectCatalogByRepository(rows, aliases);
  const retained = retainOwnedProjects(consolidated.projectCatalog, [],
    old.map(project => ({ project, status: "assigned", text: "Review" })), [], key => aliases[key] ?? key);
  expect(buildProjectSummaries([], 1, [], retained).map(row => row.project)).toEqual([target]);
});

test("only a paused plain seat with a dead agent and a missing transcript loses its empty row", () => {
  const folder = path.join(os.tmpdir(), "orchard");
  const project = directoryProjectId(folder);
  const seat = { conversationId: "conversation_orchard", path: path.join(folder, "seat.jsonl") };
  const canonical = (key: string) => key;
  const listed = (key: string, wakes: boolean, status: string | undefined, gone: boolean, work = false) => {
    const keep = seatKeepsProject(key, seat, () => wakes, () => status, () => gone);
    const entries = retainOwnedProjects([{ project: key, smt: 1, conversations: 0 }], keep ? [key] : [],
      work ? [{ project: key, status: "inbox", text: "Review" }] : [], [], canonical, keep ? new Set() : new Set([key]));
    return buildProjectSummaries([], 1, [], entries).length;
  };
  expect(listed(project, false, "dead", true)).toBe(0);
  expect(listed("repo-" + "c".repeat(32), false, "dead", true)).toBe(1);
  expect(listed(project, true, "dead", true)).toBe(1);
  expect(listed(project, false, "live", true)).toBe(1);
  expect(listed(project, false, "dead", false)).toBe(1);
  expect(listed(project, false, "idle", false)).toBe(1);
  expect(listed(project, false, undefined, true)).toBe(1);
  expect(listed(project, false, "dead", true, true)).toBe(1);
  const unreadable = () => { throw Error("unavailable"); };
  expect(seatKeepsProject(project, seat, unreadable, () => "dead", () => true)).toBe(true);
  expect(seatKeepsProject(project, seat, () => false, unreadable, () => true)).toBe(true);
  expect(seatKeepsProject(project, seat, () => false, () => "dead", unreadable)).toBe(true);
  expect(seatKeepsProject(project, { ...seat, path: null }, () => false, () => "dead", () => true)).toBe(true);
});
