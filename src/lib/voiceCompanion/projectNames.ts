import { createHash } from "node:crypto";
import { isOpaqueProjectKey, readableProjectName } from "@/lib/displayNames";
import { operatorLocale } from "@/lib/operator/settings";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { reportHeaderName, reportNameSpelling } from "@/lib/projects/settings";
import type { VoiceProject } from "./boardReads";

export const projectHandle = (project: string) => `p${createHash("sha256").update(project).digest("hex").slice(0, 8)}`;
/** The name the voice reads out, in the interface language. */
export const voiceProjectName = (row: VoiceProject) =>
  (isLegatusProject(row.project) ? null : readableProjectName(row.displayName)) ?? reportHeaderName(row.project, operatorLocale() ?? "en");
/** The name a spoken request may select the project by; never the shown name of a newer source. */
export const voiceProjectSpelling = (row: VoiceProject) => isOpaqueProjectKey(row.displayName) ? reportNameSpelling(row.project) : row.displayName;
export function voiceProjectEntries(projects: readonly VoiceProject[], current?: string | null, all = false,
  clean: (text: string) => string = text => text, nameOf: (row: VoiceProject) => string = voiceProjectName) {
  const labels = new Map(projects.map(row => [row, clean(nameOf(row))]));
  const groups = new Map<string, VoiceProject[]>();
  for (const row of projects) {
    const name = labels.get(row)!.trim().toLowerCase();
    const group = groups.get(name) ?? []; group.push(row); groups.set(name, group);
  }
  return projects.filter(row => all || row.liveSeat).map(row => {
    const label = labels.get(row)!;
    const peers = groups.get(label.trim().toLowerCase())!;
    const suffix = peers.length > 1 ? !row.liveSeat ? "no orchestrator"
      : peers.filter(peer => peer.liveSeat).length > 1 ? row.folder || `orchestrator ${peers.indexOf(row) + 1}` : "" : "";
    // Disambiguating suffixes and the browser selection may change between pages.
    return { folded: label.trim().toLowerCase(), row: { name: `${label}${suffix ? ` (${suffix})` : ""}`, handle: projectHandle(row.project), inView: current === row.project,
      orchestrator: row.liveSeat, openTasks: row.openTaskCount } };
  });
}

export function voiceProjectRows(projects: readonly VoiceProject[], current?: string | null, all = false, nameOf = voiceProjectName) {
  return voiceProjectEntries(projects, current, all, undefined, nameOf).map(entry => entry.row)
    .sort((a, b) => Number(b.inView) - Number(a.inView) || a.name.localeCompare(b.name));
}
