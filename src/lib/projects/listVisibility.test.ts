import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
      expect(projectListOmission(projectIdentityFromRepositoryRoot(repo)!.project, repo, roots)).toBeUndefined();
    }
  } finally { fs.rmSync(base, { recursive: true }); }
});

test.each(["missing", "service"] as const)("%s membership follows ownership without dropping history", listOmission => {
  const project = "garden";
  const catalog = [{ project, smt: 100, conversations: 1, listOmission }];
  const canonical = (key: string) => key === "old" ? project : key;
  const listed = (owners: string[] | null, status: "assigned" | "done", state: "running" | "completed" | "closed") => {
    const result = retainOwnedProjects(catalog, owners, [{ project: "old", status }], [{ project, state }], canonical);
    expect(result).toHaveLength(1);
    return buildProjectSummaries([], 200, [], result).length;
  };
  expect(listed([], "assigned", "closed")).toBe(1);
  expect(listed([], "done", "closed")).toBe(0);
  expect(listed([], "done", "completed")).toBe(0);
  expect(listed([], "done", "running")).toBe(1);
  expect(listed([project], "done", "closed")).toBe(1);
  expect(listed(null, "done", "closed")).toBe(1);
});

test("old and fresh service conversations remain searchable and open by path without restoring a row", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-"));
  const sessions = path.join(base, "sessions");
  fs.mkdirSync(sessions);
  const old = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(base, "state");
  try {
    const raw = [path.join(process.env.LLV_STATE_DIR, "scratch", "stage"), path.join(os.tmpdir(), "helper"),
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
      [{ project, status: "inbox" }], [], key => key);
    expect(buildProjectSummaries([], 1, [], rows)).toEqual([]);
  }
});

test("monitor cards alone do not retain a row, a designated seat does", () => {
  const project = "garden";
  const rows = [{ project, listOmission: "missing" as const, conversations: 1, smt: 0 }];
  const cards = ["one", "two"].map(fact => ({ project, status: "inbox" as const, details: "monitor-fact: " + fact }));
  expect(retainOwnedProjects(rows, [], cards, [], key => key)[0]?.listOmission).toBe("missing");
  expect(retainOwnedProjects(rows, [project], cards, [], key => key)[0]?.listOmission).toBeUndefined();
});

test("tasks under old keys retain only the canonical repository", async () => {
  const { consolidateProjectCatalogByRepository } = await import("@/app/api/files/response");
  const target = "repo-" + "c".repeat(32);
  const old = ["a", "b"].map(letter => "dir-" + letter.repeat(32));
  const aliases = Object.fromEntries(old.map(key => [key, target]));
  const rows = [...old, target].map(project => ({ project, listOmission: "missing" as const, conversations: 1, smt: 0 }));
  const consolidated = consolidateProjectCatalogByRepository(rows, aliases);
  const retained = retainOwnedProjects(consolidated.projectCatalog, [],
    old.map(project => ({ project, status: "assigned" })), [], key => aliases[key] ?? key);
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
      work ? [{ project: key, status: "inbox" }] : [], [], canonical, keep ? new Set() : new Set([key]));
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
