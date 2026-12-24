/**
 * Which projects are linked, over which link, and which machine runs a task
 * (docs/design/linked-installs.md M.2, M.4). Read on every task write, so the
 * answer is cached behind the stat of every file it comes from and the
 * `board_links` revision: with nothing shared it costs one stat.
 */
import path from "node:path";

import { stateDir } from "@/lib/configDir";
import { projectStoreSignature } from "@/lib/projects/persistence";
import { cachedJsonFile, fileRevision } from "@/lib/state/cachedJsonFile";
import type { BoardTask } from "@/lib/tasks/types";

import { boardLinksRevision, remoteBoard } from "./boardLinks";
import { installPrefix } from "./stamp";
import { grantById, readGrantSnapshot, readPeerSnapshot, sharedProjectSelection, type Grant, type Link, type LinkDatabaseObservation, type SharedProject } from "./state";

export type LinkedPeer = { key: string; side: "peer" | "grant"; id: string; install: string; prefix: string; label: string; projects: ReadonlySet<string> };
export type LinkedContext = { self: { id: string; prefix: string } | null; all: ReadonlySet<string>; links: readonly LinkedPeer[]; labels: ReadonlyMap<string, string> };

const EMPTY: LinkedContext = { self: null, all: new Set(), links: [], labels: new Map() };
let cached: { signature: string; shared: readonly SharedProject[]; context: LinkedContext } | null = null;

const stat = (file: string) => {
  try { return fileRevision(file); } catch { return null; }
};

const selfIdentity = cachedJsonFile(raw => {
  try {
    if (raw === null) return null;
    const value = JSON.parse(raw) as { v?: unknown; installId?: unknown };
    const id = value.v === 1 && typeof value.installId === "string" && /^[0-9a-f-]{36}$/.test(value.installId) ? value.installId : null;
    return id ? { id, prefix: installPrefix(id) } : null;
  } catch { return null; }
}, "links/install-identity");

export function linkedSelf(): LinkedContext["self"] {
  return selfIdentity.read(path.join(stateDir(), "links/self.json"));
}

const linkedProjects = new WeakMap<Grant | Link, { shared: readonly SharedProject[]; remote: readonly SharedProject[]; link: LinkedPeer }>();
function projectLink(side: LinkedPeer["side"], row: Grant | Link, shared: readonly SharedProject[], remote = remoteBoard(row.id).projects): LinkedPeer {
  const held = linkedProjects.get(row);
  if (held?.remote === remote && held.shared === shared) return held.link;
  const local = new Set(shared.map(project => project.key));
  const projects = new Set(remote.filter(project => local.has(project.key)).map(project => project.key));
  const link = { key: `${side}:${row.id}`, side, id: row.id, install: row.install, prefix: installPrefix(row.install), label: row.label, projects };
  linkedProjects.set(row, { shared, remote, link });
  return link;
}

/** Changes whenever `linkedContext` can answer differently; null when nothing
    can be linked. The operator projection keys on it, so it only observes
    revisions: an unreadable sharing file must not fail that read. */
export function linkedContextSignature(): string | null {
  const directory = stateDir();
  const linkDirectory = path.join(directory, "links");
  const shared = stat(path.join(linkDirectory, "shared.json"));
  const selfStat = stat(path.join(linkDirectory, "self.json"));
  if (shared === null && selfStat === null) return null;
  return [directory, shared, selfStat, stat(path.join(linkDirectory, "peers.json")), stat(path.join(linkDirectory, "grants.json")),
    projectStoreSignature("project-remotes.json", directory), boardLinksRevision()].join("|");
}

/** The linked projects of every live link, and this install's identity. */
export function linkedContext(): LinkedContext {
  const directory = stateDir();
  const linkDirectory = path.join(directory, "links");
  const selfFile = path.join(linkDirectory, "self.json");
  const selfStat = stat(selfFile);
  // Nothing shared and no identity: no project can be linked, and no row can
  // name another machine this install could know.
  if (selfStat === null && stat(path.join(linkDirectory, "shared.json")) === null) return EMPTY;
  const { projects: shared, database } = sharedProjectSelection();
  const signature = [directory, selfStat, stat(path.join(linkDirectory, "peers.json")), stat(path.join(linkDirectory, "grants.json")), boardLinksRevision(database)].join("|");
  if (cached?.signature === signature && cached.shared === shared) return cached.context;
  const self = selfIdentity.read(selfFile);
  const links: LinkedPeer[] = [];
  const labels = new Map<string, string>();
  for (const peer of readPeerSnapshot()) {
    labels.set(peer.install, peer.label);
    if (peer.state === "revoked") continue;
    links.push(projectLink("peer", peer, shared));
  }
  for (const grant of readGrantSnapshot()) {
    if (!labels.has(grant.install)) labels.set(grant.install, grant.label);
    links.push(projectLink("grant", grant, shared));
  }
  const all = new Set(links.flatMap((link) => [...link.projects]));
  const context: LinkedContext = { self, all, links, labels };
  cached = { signature, shared, context };
  return context;
}

export function linkedPeer(side: "peer" | "grant", id: string, selection?: { projects: readonly SharedProject[]; remote?: readonly SharedProject[]; database?: LinkDatabaseObservation }): LinkedPeer | null {
  const row = side === "grant" ? grantById(id) : readPeerSnapshot().find(peer => peer.id === id && peer.state !== "revoked");
  if (!row) return null;
  const { projects: shared, database } = selection ?? sharedProjectSelection();
  if (!shared.length) {
    const directory = path.join(stateDir(), "links");
    if (stat(path.join(directory, "shared.json")) === null && stat(path.join(directory, "self.json")) === null) return null;
  }
  return projectLink(side, row, shared, selection?.remote ?? remoteBoard(id, database).projects);
}

/** M.4: absent means this machine. */
export function runsHere(task: Pick<BoardTask, "machine">, context: LinkedContext = linkedContext()): boolean {
  return !task.machine || task.machine === context.self?.id;
}

export function machineLabel(installId: string, context: LinkedContext = linkedContext()): { label: string; linked: boolean } {
  const live = context.links.find((link) => link.install === installId);
  if (live) return { label: live.label, linked: true };
  return { label: context.labels.get(installId) ?? installId.slice(0, 8), linked: false };
}

export const TASK_RUNS_ELSEWHERE = "TASK_RUNS_ELSEWHERE";

export type RunsElsewhereRefusal = { code: typeof TASK_RUNS_ELSEWHERE; error: string; status: 409; taskId: string; machine: string };

/** The one guard at every seam where work starts or reaches an agent. */
export function runsElsewhere(task: Pick<BoardTask, "id" | "text" | "machine">, context: LinkedContext = linkedContext()): RunsElsewhereRefusal | null {
  if (runsHere(task, context)) return null;
  const { label, linked } = machineLabel(task.machine!, context);
  const title = task.text.split("\n", 1)[0]!.slice(0, 80);
  return { code: TASK_RUNS_ELSEWHERE, status: 409, taskId: task.id, machine: label,
    // The doc's text adds "Use Run here to ask for it"; that control ships
    // with the M2 UI, so until then the refusal names the owner only.
    error: linked
      ? `${TASK_RUNS_ELSEWHERE}: "${title}" runs on ${label}; its own orchestrator starts it there.`
      : `${TASK_RUNS_ELSEWHERE}: "${title}" runs on ${label}, which is not linked; this machine does not launch it.` };
}

/** The first refusal among tasks a seam resolved, or null. */
export function firstRunsElsewhere(tasks: readonly Pick<BoardTask, "id" | "text" | "machine">[]): RunsElsewhereRefusal | null {
  if (!tasks.some((task) => task.machine)) return null;
  const context = linkedContext();
  for (const task of tasks) {
    const refusal = runsElsewhere(task, context);
    if (refusal) return refusal;
  }
  return null;
}

/** What `list_tasks` and `get_task` answer about ownership (M.4): the machine
    as a label, whether this machine starts it, and a pending handover. Only on
    tasks that were ever in a linked project. */
export function taskOwnership(task: Pick<BoardTask, "machine" | "handover">, context: LinkedContext = linkedContext()): { machine?: string; runsHere?: boolean; handover?: { to: string } } {
  if (!task.machine) return {};
  const here = runsHere(task, context);
  const owner = here ? "this machine" : machineLabel(task.machine, context);
  const label = typeof owner === "string" ? owner : `${owner.label}${owner.linked ? "" : " (not linked)"}`;
  return { machine: label, runsHere: here, ...(task.handover ? { handover: { to: task.handover.to === context.self?.id ? "this machine" : machineLabel(task.handover.to, context).label } } : {}) };
}

/** A task record as an agent reads it: ownership as labels, stamps left out. */
export function withOwnership<T extends Pick<BoardTask, "machine" | "handover"> & { sync?: unknown }>(task: T): T {
  if (!task.machine && task.sync === undefined) return task;
  const { sync: _sync, ...rest } = task;
  return { ...rest, ...taskOwnership(task) } as T;
}
