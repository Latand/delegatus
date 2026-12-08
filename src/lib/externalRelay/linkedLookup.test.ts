import { expect, test } from "bun:test";
import type { LinkedContext, LinkedPeer } from "@/lib/links/linked";
import { UNTITLED_TASK_TEXT, type BoardTask } from "@/lib/tasks/types";
import { ROUTE_WEIGHTS, type RouteEvidence } from "./contextRoute";
import { linkedLookup, LOOKUP_ROWS, type LinkedLookupPorts } from "./linkedLookup";

// Invented projects, installs and tasks only.
const directory = { labels: new Map([["repo-atlas", "Atlas Compose"], ["repo-beacon", "Beacon"], ["repo-cobalt", "Cobalt"]]) };
const allowed = new Set(["repo-atlas", "repo-beacon"]);
const peer = (install: string, label: string, projects: string[], side: "peer" | "grant" = "peer"): LinkedPeer =>
  ({ key: `${side}:${install}`, side, id: `${install}-link`, install, prefix: install.slice(0, 4), label, projects: new Set(projects) });
const context = (links: LinkedPeer[]): LinkedContext => ({ self: { id: "install-here", prefix: "here" },
  all: new Set(links.flatMap(link => [...link.projects])), links, labels: new Map(links.map(link => [link.install, link.label])) });
const task = (id: string, project: string, text: string, machine?: string, updatedAt = "2026-11-01T00:00:00.000Z"): BoardTask =>
  ({ id, project, text, status: "doing", createdAt: updatedAt, updatedAt, ...(machine ? { machine } : {}) }) as unknown as BoardTask;
const links = [
  peer("install-studio", "Studio box", ["repo-atlas"]),
  peer("install-down", "Night server", ["repo-atlas"]),
  peer("install-lab", "Lab rack", ["repo-cobalt"]),
  peer("install-field", "Field kit", ["repo-beacon"], "grant"),
];
const tasks = [
  task("t-here", "repo-atlas", "Atlas report totals are wrong"),
  task("t-studio", "repo-atlas", "Fix report totals in the export", "install-studio"),
  task("t-studio-untitled", "repo-atlas", UNTITLED_TASK_TEXT, "install-studio"),
  task("t-studio-cobalt", "repo-cobalt", "Cobalt report totals", "install-studio"),
  task("t-down", "repo-atlas", "Report totals broken overnight", "install-down"),
  task("t-lab", "repo-cobalt", "Report totals on the rack", "install-lab"),
  task("t-unrelated", "repo-beacon", "Unrelated cleanup"),
];
const ports = (overrides: Partial<LinkedLookupPorts> = {}): LinkedLookupPorts => ({
  linked: () => context(links), tasks: () => tasks, selfLabel: () => "Home desk",
  peerReachable: id => id === "install-down-link" ? false : true, ...overrides,
});
const ask = (text: string, weight: number = ROUTE_WEIGHTS.trigger): RouteEvidence[] => [{ text, weight }];
const privateChat = { privateChat: true, conversation: [] };

test("an owner lookup returns entitled installs' matches, names an unreachable one, and reads nothing unshared", () => {
  const found = linkedLookup(ask("What happened with the report totals?"), allowed, directory, privateChat, ports());
  expect(found).toEqual({
    installations: [
      { installation: "Home desk", here: true, status: "available",
        matches: [{ task: "t-here", text: "Atlas report totals are wrong", status: "doing", project: "Atlas Compose", updatedAt: "2026-11-01T00:00:00.000Z" }] },
      { installation: "Field kit", here: false, status: "available", matches: [] },
      { installation: "Night server", here: false, status: "unavailable", matches: [] },
      { installation: "Studio box", here: false, status: "available",
        matches: [{ task: "t-studio", text: "Fix report totals in the export", status: "doing", project: "Atlas Compose", updatedAt: "2026-11-01T00:00:00.000Z" }] },
    ],
    outOfScope: 1,
  });
  const text = JSON.stringify(found);
  // An unreachable install is not searched; a project or install the owner may not reach is never read.
  for (const withheld of ["t-down", "t-lab", "t-studio-cobalt", "t-studio-untitled", "Lab rack", "Cobalt"]) expect(text).not.toContain(withheld);
});

test("a group chat hears only the install and project names its own messages contain", () => {
  const found = linkedLookup(ask("report totals again"), allowed, directory,
    { privateChat: false, conversation: [{ text: "the Studio box had this" }] }, ports());
  expect(found?.installations.map(row => row.installation)).toEqual([null, null, null, "Studio box"]);
  expect(found?.installations.flatMap(row => row.matches).map(row => row.project)).toEqual([null, null]);
  expect(JSON.stringify(found)).not.toContain("Home desk");
  expect(JSON.stringify(found)).not.toContain("Atlas Compose");
});

test("chat history alone searches nothing, and an unlinked install does no work", () => {
  const found = linkedLookup(ask("report totals", ROUTE_WEIGHTS.history), allowed, directory, privateChat, ports());
  expect(found?.installations.every(row => row.matches.length === 0)).toBe(true);
  let reads = 0;
  expect(linkedLookup(ask("report totals"), allowed, directory, privateChat,
    ports({ linked: () => context([]), tasks: () => { reads++; return tasks; } }))).toBeNull();
  expect(linkedLookup(ask("report totals"), new Set(), directory, privateChat, ports({ tasks: () => { reads++; return tasks; } }))).toBeNull();
  expect(reads).toBe(0);
});

test("matches are bounded per install and ordered by score, then recency, then id", () => {
  const many = Array.from({ length: LOOKUP_ROWS + 3 }, (_, index) =>
    task(`t-${String(index).padStart(2, "0")}`, "repo-atlas", "report totals", "install-studio", `2026-11-0${1 + (index % 3)}T00:00:00.000Z`));
  const best = task("t-best", "repo-atlas", "report totals export", "install-studio", "2026-10-01T00:00:00.000Z");
  const run = (rows: BoardTask[]) => linkedLookup(ask("report totals export"), allowed, directory, privateChat, ports({ tasks: () => rows }))!
    .installations.find(row => row.installation === "Studio box")!.matches.map(row => row.task);
  const forward = run([...many, best]);
  expect(forward).toHaveLength(LOOKUP_ROWS);
  expect(forward[0]).toBe("t-best");
  expect(forward.slice(1)).toEqual(["t-02", "t-05", "t-01", "t-04"]);
  expect(run([best, ...many].reverse())).toEqual(forward);
});

test("an install linked over both a grant and a peer is listed and searched once", () => {
  const both = [peer("install-studio", "Studio box", ["repo-atlas"], "grant"), peer("install-studio", "Studio box", ["repo-atlas"])];
  const found = linkedLookup(ask("report totals"), allowed, directory, privateChat,
    ports({ linked: () => context(both), peerReachable: () => true }));
  expect(found?.installations.find(row => row.installation === "Studio box")).toMatchObject({ status: "available", matches: [{ task: "t-studio" }] });
  expect(found?.outOfScope).toBe(0);
});
