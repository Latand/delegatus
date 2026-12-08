import { linkedContext, type LinkedContext } from "@/lib/links/linked";
import { readSelf } from "@/lib/links/self";
import { readPeers } from "@/lib/links/state";
import type { NamedProjectDirectory } from "@/lib/projects/nameResolution";
import { loadTasksForList } from "@/lib/tasks/store";
import { UNTITLED_TASK_TEXT, type BoardTask } from "@/lib/tasks/types";
import { ROUTE_WEIGHTS, routeLabelsShown, type RouteEvidence } from "./contextRoute";
import { messageWords, sameSpokenWord } from "./spokenProjects";

/**
 * A verified owner's lookup of earlier work across every installation the
 * owner may reach for it: this one and each linked installation that shares a
 * project the owner may route to. It reads the board copy linked boards keep
 * for shared projects (docs/design/linked-installs.md), so it sees exactly
 * what each link already shares, redacted as it was shared, and nothing a
 * link does not share. A linked installation whose last call failed is named
 * as unavailable and contributes no rows; one that shares nothing the owner
 * may reach is only counted.
 */

/** Rows per installation, best match first. */
export const LOOKUP_ROWS = 5;
const MIN_WORD = 4;

export type LookupRow = { task: string; text: string; status: string; project: string | null; updatedAt: string };
export type LookupInstallation = {
  /** The installation's own name; null when this chat may not hear it. */
  installation: string | null;
  here: boolean;
  /** available: searched; unavailable: this install's last call to it failed, so it is not searched. */
  status: "available" | "unavailable";
  matches: LookupRow[];
};
export type LinkedLookup = {
  installations: LookupInstallation[];
  /** Linked installations that share no project this owner may reach: nothing of theirs is read. */
  outOfScope: number;
};

export type LinkedLookupPorts = {
  linked?: () => LinkedContext;
  tasks?: () => readonly BoardTask[];
  selfLabel?: () => string | null;
  peerReachable?: (id: string) => boolean | null;
};

function peerReachable(id: string): boolean | null {
  const peer = readPeers().peers.find(item => item.id === id);
  return peer ? peer.state === "active" : null;
}

const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const queryWords = (evidence: readonly RouteEvidence[]) => [...new Set(evidence
  .filter(item => item.weight >= ROUTE_WEIGHTS.chain)
  .flatMap(item => messageWords(item.text)).filter(word => word.length >= MIN_WORD))];

/**
 * Searches the request's own words, quotes and reply chain (never wider chat
 * history) against the tasks of every entitled installation. Returns null when
 * this installation has no live link, so an unlinked install does no work.
 */
export function linkedLookup(evidence: readonly RouteEvidence[], allowed: ReadonlySet<string>,
  directory: Pick<NamedProjectDirectory, "labels">, chat: { privateChat: boolean; conversation: readonly { text?: unknown }[] },
  ports: LinkedLookupPorts = {}): LinkedLookup | null {
  let linked: LinkedContext;
  try { linked = (ports.linked ?? linkedContext)(); }
  catch { return null; }
  if (!linked.links.length || !allowed.size) return null;
  const words = queryWords(evidence);
  const reachable = ports.peerReachable ?? peerReachable;
  type Install = { id: string | null; label: string | null; here: boolean; projects: Set<string>; reachable: boolean | null };
  const here: Install = { id: linked.self?.id ?? null, label: (ports.selfLabel ?? (() => readSelf()?.label ?? null))(),
    here: true, projects: new Set(allowed), reachable: true };
  const others = new Map<string, Install>();
  let outOfScope = 0;
  const seen = new Set<string>();
  for (const link of linked.links) {
    if (link.install === here.id) continue;
    const shared = [...link.projects].filter(project => allowed.has(project));
    if (!shared.length) {
      if (!seen.has(link.install)) { seen.add(link.install); outOfScope++; }
      continue;
    }
    const prior = others.get(link.install);
    const state = link.side === "peer" ? reachable(link.id) : null;
    others.set(link.install, { id: link.install, label: prior?.label ?? link.label, here: false,
      projects: new Set([...(prior?.projects ?? []), ...shared]),
      reachable: prior?.reachable === true || state === true ? true : prior?.reachable === false || state === false ? false : null });
  }
  // An install counted as out of scope over one link but sharing over another is in scope.
  for (const id of others.keys()) if (seen.has(id)) outOfScope--;
  const installs = [here, ...[...others.values()].sort((a, b) => byText((a.label ?? "").toLowerCase(), (b.label ?? "").toLowerCase()) || byText(a.id!, b.id!))];
  const labels = [...new Set([...installs.map(install => install.label), ...[...allowed].map(project => directory.labels.get(project) ?? null)]
    .filter((label): label is string => !!label))];
  const shown = routeLabelsShown(chat.privateChat, chat.conversation, labels);
  const projectLabel = (project: string) => { const label = directory.labels.get(project) ?? null; return label && shown.has(label) ? label : null; };
  const rows = new Map<Install, { row: LookupRow; score: number }[]>(installs.map(install => [install, []]));
  if (words.length) {
    const machineOf = new Map(installs.flatMap(install => install.here ? [] : [[install.id!, install] as const]));
    for (const task of (ports.tasks ?? loadTasksForList)()) {
      const install = !task.machine || task.machine === here.id ? here : machineOf.get(task.machine);
      if (!install || install.reachable === false || !install.projects.has(task.project) || task.text === UNTITLED_TASK_TEXT) continue;
      const taskWords = messageWords(task.text);
      const score = words.filter(word => taskWords.some(said => sameSpokenWord(said, word) || sameSpokenWord(word, said))).length;
      if (score < Math.min(2, words.length)) continue;
      rows.get(install)!.push({ score, row: { task: task.id, text: [...task.text.split("\n")[0]!].slice(0, 140).join(""),
        status: task.status, project: projectLabel(task.project), updatedAt: task.updatedAt } });
    }
  }
  return {
    installations: installs.map(install => ({
      installation: install.label && shown.has(install.label) ? install.label : null,
      here: install.here,
      status: install.reachable === false ? "unavailable" as const : "available" as const,
      matches: rows.get(install)!.sort((a, b) => b.score - a.score || byText(b.row.updatedAt, a.row.updatedAt) || byText(a.row.task, b.row.task))
        .slice(0, LOOKUP_ROWS).map(item => item.row),
    })),
    outOfScope: Math.max(0, outOfScope),
  };
}
