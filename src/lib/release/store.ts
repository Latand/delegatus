import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { withFileTransactionSync } from "@/lib/state/fileTransaction";
import { redactMonitorText } from "@/lib/monitor/redact";
import type { CreatePipelineRequest } from "@/lib/pipelines/types";
import type { ReleaseDecision, ReleaseOutcome } from "./policy";
import type { ReleaseSettingChange } from "./settings";
import type { SeatTickSettingsActor } from "@/lib/monitor/seatTickSettings";
export const RELEASE_VERSION_REVERTED = "release-version-reverted";
export interface ReleaseRun {
  key: string; cut: string; lastTag: string; trigger: string; startedAt: number;
  requestedAt?: string | null;
  /** Absent on legacy preparation lanes. One live record owns both phases. */
  phase?: "publish";
  releasePipelineId?: string;
  verifiedCapture?: { commit: string; seal: string };
  taskId: string | null; pipelineId: string | null; request: CreatePipelineRequest | null;
}
export interface ReleaseProject {
  live: ReleaseRun | null;
  history: (ReleaseRun & { outcome: ReleaseOutcome; at: number; reason?: string })[];
  /** Compact terminal evidence for preparations that outlast the recent history. */
  retiredPreparations?: string[];
  /** Supersession evidence persisted by the previous writer. */
  supersededPreparations?: string[];
  request: { at: string; by: SeatTickSettingsActor; why: string | null; taskId?: string } | null;
  hold: { reason: string; at: string; by: SeatTickSettingsActor } | null;
  observation: (ReleaseDecision & { at: number; lastTag: string; nextEligibleAt: number }) | null;
  blocked: { kind: number; since: number; episode: string } | null;
}
const empty = (): ReleaseProject => ({ live: null, history: [], request: null, hold: null, observation: null, blocked: null });
function read(): Record<string, ReleaseProject> {
  try {
    const data = JSON.parse(fs.readFileSync(statePath("release-runs.json"), "utf8"));
    if (!data || data.version !== 1 || !data.projects || typeof data.projects !== "object") throw new Error("invalid release record");
    return data.projects;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}
export function readReleaseProject(project: string): ReleaseProject { return read()[project] ?? empty(); }
export function terminalReleasePreparation(run: ReleaseProject["history"][number]): string | null {
  if (run.outcome === "superseded") return run.releasePipelineId ?? run.pipelineId;
  if (run.outcome === "failed" && run.reason === RELEASE_VERSION_REVERTED) {
    return run.phase === "publish" ? run.releasePipelineId ?? null : run.pipelineId;
  }
  return null;
}
export function appendReleaseOutcome(row: ReleaseProject, outcome: ReleaseProject["history"][number]): ReleaseProject {
  const history = [...row.history, outcome];
  const evicted = history.slice(0, -10).map(terminalReleasePreparation).filter(id => id !== null);
  return { ...row, history: history.slice(-10),
    ...(evicted.length ? { retiredPreparations: [...new Set([...(row.retiredPreparations ?? []), ...evicted])] } : {}) };
}
export function mutateReleaseProject(project: string, mutate: (row: ReleaseProject) => ReleaseProject): ReleaseProject {
  const file = statePath("release-runs.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withFileTransactionSync(file, "release runs busy", () => {
    const projects = read(); const row = mutate(projects[project] ?? empty());
    const temporary = `${file}.${process.pid}.new`;
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, projects: { ...projects, [project]: row } }), { mode: 0o600 });
    fs.renameSync(temporary, file); return row;
  });
}
export function releaseControlChange(project: string, change: ReleaseSettingChange, actor: SeatTickSettingsActor, at: string): void {
  if (!change.requestNow && !Object.hasOwn(change, "hold")) return;
  mutateReleaseProject(project, row => ({ ...row,
    ...(change.requestNow ? { request: row.request ?? { at, by: actor, why: change.why ? redactMonitorText(change.why).slice(0, 500) : null, ...(change.taskId ? { taskId: change.taskId } : {}) } } : {}),
    ...(Object.hasOwn(change, "hold") ? { hold: change.hold ? { reason: redactMonitorText(change.hold).slice(0, 500), by: actor, at } : null } : {}),
  }));
}
