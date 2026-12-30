import { engineReadiness, type EngineName } from "@/lib/accounts/engineConnection";
import { defaultModelFor } from "@/lib/agent/models";
import { loadRoleDefinitions } from "@/lib/roles/store";
import type { RoleConfig } from "@/lib/roles/types";
import { launchAutonomousConversation, type SpawnedTurnObservation } from "@/lib/agent/autonomousConversation";
import { repoDirForProject, type SeatTickSources } from "@/lib/monitor/seatTickSources";
import type { SeatTickCheckInput } from "@/lib/monitor/types";
import type { ReportSpawnResult } from "@/lib/telegram/reportSpawn";
import { effectiveCurationSetting } from "@/lib/monitor/seatTickSettings";
import { canonicalProject } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { roleMemoryEnabled } from "../settings";
import { curatableImportId } from "../importSync";
import { selectImportBatch } from "../importCuration";
import { withSystemRunTask } from "@/lib/tasks/systemRun";
import { curatorBrief } from "./brief";
import { admissionHeld, admissionHold, hostAdmission, settle, completedByDeadline, observeCuratorTurn, curationTimedOut, type CurationAdmissionPorts } from "./admission";
import { claimPass, curationStatusCooperatively, currentPassAuthority, machinePassAuthority, patchPass, readPassAuthority, passIsLive, type CuratorPass } from "./store";
import { bindLaunch, closeLaunch, findLaunch } from "./launchEvidence";
import { LAUNCH_GRACE_MS, type LaunchWait } from "./launchState";
import { redactMonitorText } from "@/lib/monitor/redact";
import { stateDatabaseBusy, stateLockDeferral } from "@/lib/state/lockWait";
import { outsideSeatTickWork } from "@/lib/monitor/seatTickWork";

export interface CurationController {
  reconcile(project: string, sweepIsCurrent?: () => boolean): Promise<string | null>;
  launchIfDue(input: SeatTickCheckInput): Promise<string | null>;
  /** Internal sweep coordination; production controllers add these methods. */
  finishProject?(project: string): void;
  fresh?(project: string): CurationController;
  /** Queued checks publish their inputs without waiting for later projects. */
  finishSweep?(): Promise<string | null>;
}
export interface CurationPorts extends CurationAdmissionPorts {
  sources: SeatTickSources;
  engineReadiness?: typeof engineReadiness;
  launch?: (body: Record<string, unknown>, authorize: () => void) => Promise<ReportSpawnResult>;
  observe?: (pass: CuratorPass) => Promise<SpawnedTurnObservation>;
  launchTimeoutMs?: number;
}

/** One ephemeral owner per seat sweep. It waits for every project's refreshed
 * wake state before making one machine-wide choice. A new sweep reads all
 * authority again; shared recovery and launch outlive individual project
 * checks and retain admission and release-generation fences. */
export function curationForSweep(controller: CurationController, projects: readonly string[] = [], sweepIsCurrent: () => boolean = () => true, deferLaunch = false): CurationController {
  let reconcile: Promise<string | null> | undefined;
  const expected = new Set(projects);
  const ready = new Set<string>();
  const inputs: SeatTickCheckInput[] = [];
  let resolveReady!: () => void;
  const allReady = new Promise<void>(resolve => { resolveReady = resolve; });
  const markReady = (project: string) => {
    if (!expected.has(project)) return;
    ready.add(project);
    if (ready.size === expected.size) resolveReady();
  };
  let launch: Promise<string | null> | undefined;
  const choose = () => {
    if (!sweepIsCurrent()) return Promise.resolve(null);
    const eligible = inputs.find(candidate => candidate.settings.enabled);
    return eligible ? outsideSeatTickWork(() => controller.launchIfDue({ ...eligible, sweepIsCurrent })) : Promise.resolve("curation: paused, wakes off");
  };
  return {
    reconcile: project => {
      // A queued follower must not spend its own budget on a shared recovery
      // which already exhausted the first project's check. finishSweep owns
      // the remaining wait before a new machine-wide choice can be made.
      if (deferLaunch && reconcile) return Promise.resolve(null);
      return reconcile ??= outsideSeatTickWork(() =>
        sweepIsCurrent() ? controller.reconcile(project, sweepIsCurrent) : Promise.resolve(null));
    },
    finishProject: markReady,
    fresh: project => curationForSweep(controller, [project], sweepIsCurrent),
    finishSweep: async () => {
      if (deferLaunch) await reconcile;
      return ready.size === expected.size ? launch ??= choose() : null;
    },
    // Each check publishes its fully updated wake state before the single
    // machine-wide scan. A failed check releases its place in the barrier from
    // finishProject, so it cannot strand the other projects.
    launchIfDue: input => {
      if (expected.size) {
        inputs.push(input);
        markReady(input.project);
        if (deferLaunch) return Promise.resolve(null);
        return launch ??= allReady.then(choose);
      }
      if (!input.settings.enabled) return Promise.resolve("curation: paused, wakes off");
      return launch ??= controller.launchIfDue(input);
    },
  };
}
const detailOf = (value: unknown) => {
  const text = redactMonitorText(value instanceof Error ? value.message : typeof value === "string" ? value : "").replace(/\s+/g, " ").trim();
  return text.slice(0, 200) || null;
};
/** Keeps the pass and its claim, with the reason a reader can see. */
function hold(pass: CuratorPass, wait: LaunchWait, message: string, detail: string | null = null): string {
  const current = readPassAuthority(pass.id);
  if (current && passIsLive(current) && (current.launchWait !== wait || (current.launchDetail ?? null) !== detail)) patchPass(pass.id, { launchWait: wait, launchDetail: detail });
  return message;
}
function observeTurn(pass: CuratorPass, ports: CurationPorts) {
  return ports.observe ? ports.observe(pass) : observeCuratorTurn(pass, ports.sources);
}
/** Ends a pass that never recorded its conversation, once evidence allows it.
 * A launch that left a trace is recorded instead of being called failed. */
async function endLaunch(pass: CuratorPass, ports: CurationPorts, failure: string, sweepIsCurrent: () => boolean, detail: string | null = null): Promise<string | null> {
  // An already settled pass only reports its own result here.
  if (pass.conversationId || !passIsLive(readPassAuthority(pass.id))) return settle(pass, ports, failure);
  const outcome = await closeLaunch(pass, ports.sources);
  if (!sweepIsCurrent()) return null;
  const current = readPassAuthority(pass.id);
  if (!current || !passIsLive(current)) return null;
  if (outcome.kind === "unknown") return hold(current, "unreadable", "curation: launch result unknown, launch records unreadable");
  if (outcome.kind === "started") {
    const bound = bindLaunch(current, outcome.found);
    // A receipt may have won the race with the close fence.
    if (failure === "timed-out" && outcome.found.receipt) {
      const terminal = await observeTurn(bound, ports);
      if (!sweepIsCurrent()) return null;
      if (completedByDeadline(bound, terminal)) return settle(bound, ports, terminal.turnError ? "turn-error" : null, terminal.finalText);
    }
    const ended = failure.startsWith("abandoned:") || failure === "timed-out" || outcome.found.host === "dead";
    return ended ? settle(bound, ports, failure, null, detail) : hold(bound, "unproven", "curation: launch result unknown, its conversation exists", detail);
  }
  return settle(current, ports, failure === "timed-out" ? "launch-failed" : failure, null, detail ?? current.launchDetail ?? null);
}
async function launch(pass: CuratorPass, ports: CurationPorts, sweepIsCurrent: () => boolean = () => true): Promise<string | null> {
  if (!sweepIsCurrent()) return null;
  const host = await hostAdmission(pass.project, ports, pass);
  if (!sweepIsCurrent()) return null;
  if (host.held !== null) return endLaunch(pass, ports, `abandoned: ${host.held}`, sweepIsCurrent);
  const held = admissionHold(pass.project, ports, pass); if (held) return hold(pass, held.kind, held.text);
  if (!pass.repoDir) return settle(pass, ports, "no-repository");
  if (!pass.launchBody) {
    const readiness = ports.engineReadiness ?? engineReadiness;
    const connected = (["claude", "codex"] as const).filter(engine => readiness(engine, pass.project) === "connected");
    const engine: EngineName | undefined = connected.length === 1 ? connected[0] : undefined;
    const runtime: Partial<RoleConfig> = engine && loadRoleDefinitions(pass.project).find(role => role.id === "curator")?.config.engine !== engine
      ? { engine, model: defaultModelFor(engine), effort: "high" } : {};
    // Freeze the fallback with the attempt so recovery keeps its launch identity.
    pass = patchPass(pass.id, { state: "launching", admittedHost: host.custody, launchBody: {
      role: "curator", roleParams: {}, ...runtime, prompt: curatorBrief(pass.project),
      project: pass.project, cwd: pass.repoDir, title: "Role memory curation", clientAttemptId: pass.id,
      mcpServers: ["viewer"], notifyLauncher: false,
    } })!;
  }
  const fresh = readPassAuthority(pass.id);
  if (!fresh || !passIsLive(fresh)) return null;
  let launchBody: Record<string, unknown>;
  try { launchBody = await withSystemRunTask(pass.launchBody!, new Date(ports.sources.now()).toISOString()); }
  catch (error) {
    if (!sweepIsCurrent()) return null;
    if (stateLockDeferral(error) || stateDatabaseBusy(error)) return hold(pass, "busy", "curation: launch waits, the state store is busy");
    return endLaunch(pass, ports, "launch-preparation", sweepIsCurrent, detailOf(error));
  }
  if (!sweepIsCurrent()) return null;
  const heldAgain = admissionHold(pass.project, ports, pass); if (heldAgain) return hold(pass, heldAgain.kind, heldAgain.text);
  // Written before the request leaves: from here on a launch may exist.
  pass = patchPass(pass.id, { launchedAt: pass.launchedAt ?? new Date(ports.sources.now()).toISOString(), launchWait: null, launchDetail: null })!;
  if (!passIsLive(pass)) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const authorize = () => {
    if (!sweepIsCurrent()) throw Error("curation sweep ended");
    const ineligible = host.guard();
    if (ineligible) { settle(pass, ports, `abandoned: ${ineligible}`); throw Error(`curation admission held: ${ineligible}`); }
    if (admissionHeld(pass.project, ports, pass)) throw Error("curation admission held");
    if (machinePassAuthority()?.id !== pass.id || !passIsLive(readPassAuthority(pass.id))) throw Error("curation pass ended");
  };
  const response = await Promise.race([
    (ports.launch ?? launchAutonomousConversation)(launchBody, authorize),
    new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ports.launchTimeoutMs ?? LAUNCH_GRACE_MS); }),
  ]).catch(error => {
    if (sweepIsCurrent()) hold(pass, "error", "", detailOf(error));
    throw error;
  }).finally(() => { if (timer) clearTimeout(timer); });
  if (!sweepIsCurrent()) return null;
  const ineligibleAfterLaunch = host.guard();
  if (ineligibleAfterLaunch) return endLaunch(readPassAuthority(pass.id) ?? pass, ports, `abandoned: ${ineligibleAfterLaunch}`, sweepIsCurrent);
  if (!passIsLive(readPassAuthority(pass.id))) return null;
  if (!response) return hold(pass, "no-answer", "curation: launch pending");
  if (response.body.code === "AUTO_UPDATE_DRAIN") {
    patchPass(pass.id, { launchedAt: null, launchWait: "update" }); return "curation: held for the automatic update";
  }
  if (response.status < 200 || response.status >= 300) {
    const failure = ["project_account_refused", "ENGINE_NOT_CONNECTED", "service_tier_unavailable"].includes(String(response.body.code)) ? "no-account" : "launch-refused";
    return endLaunch(pass, ports, failure, sweepIsCurrent, detailOf(response.body.error));
  }
  patchPass(pass.id, { state: response.body.state === "starting" ? "launching" : "running", launchId: typeof response.body.launchId === "string" ? response.body.launchId : null, conversationId: typeof response.body.conversationId === "string" ? response.body.conversationId : null, transcriptPath: typeof response.body.path === "string" ? response.body.path : null });
  return `curation: launched ${pass.id}`;
}
export async function reconcileCuration(project: string, ports: CurationPorts, sweepIsCurrent: () => boolean = () => true): Promise<string | null> {
  if (!sweepIsCurrent()) return null;
  // Every sweep checks the incumbent's own host project before recovery.
  let pass = machinePassAuthority() ?? currentPassAuthority(project);
  if (!pass || !passIsLive(pass)) return null;
  const host = await hostAdmission(pass.project, ports, pass);
  if (!sweepIsCurrent()) return null;
  if (host.held !== null) return endLaunch(pass, ports, `abandoned: ${host.held}`, sweepIsCurrent);
  // A prepared launch may have started even when its answer, launch time or
  // receipt is missing. Look for it before the request can be sent again.
  if (!pass.conversationId && pass.launchBody) {
    let found;
    try { found = await findLaunch(pass, ports.sources); }
    catch { return sweepIsCurrent() ? hold(pass, "unreadable", "curation: launch result unknown, launch records unreadable") : null; }
    if (!sweepIsCurrent()) return null;
    if (!passIsLive(readPassAuthority(pass.id))) return null;
    if (found) pass = bindLaunch(pass, found);
    if (found?.host === "dead" && !found.receipt) return settle(pass, ports, "host-died");
  }
  const overdue = curationTimedOut(pass, ports.sources.now());
  if (overdue && !pass.conversationId) return endLaunch(pass, ports, "timed-out", sweepIsCurrent);
  if (!overdue && (pass.state === "claimed" || !pass.launchedAt)) return launch(pass, ports, sweepIsCurrent);
  const observed = await observeTurn(pass, ports);
  if (!sweepIsCurrent() || !passIsLive(readPassAuthority(pass.id))) return null;
  const ineligibleAfterObserve = host.guard();
  if (ineligibleAfterObserve) return endLaunch(pass, ports, `abandoned: ${ineligibleAfterObserve}`, sweepIsCurrent);
  if (curationTimedOut(pass, ports.sources.now()) && !completedByDeadline(pass, observed)) {
    return endLaunch(pass, ports, "timed-out", sweepIsCurrent);
  }
  if (observed.conversationId) pass = patchPass(pass.id, { conversationId: observed.conversationId, launchId: observed.launchId ?? pass.launchId, transcriptPath: observed.path ?? pass.transcriptPath })!;
  const hostState = pass.state === "launching" ? ports.sources.registry().spawnHostStateForClientAttempt(pass.clientAttemptId) : null;
  if (observed.state === "failed") {
    const kind = observed.failure?.kind ?? "launch-failed";
    const detail = detailOf(observed.failure?.detail);
    if (!pass.conversationId) return endLaunch(pass, ports, kind, sweepIsCurrent, detail);
    // An unproven process may still be running; the turn limit bounds this wait.
    if (kind === "launch-failed" && hostState && hostState !== "dead") return hold(pass, "unproven", "curation: launch result unknown, its process is not confirmed", detail);
    return settle(pass, ports, kind, null, detail);
  }
  if (observed.state === "ended") return settle(pass, ports, observed.turnError ? "turn-error" : null, observed.finalText);
  if (hostState === "live") patchPass(pass.id, { state: "running", launchWait: null, launchDetail: null });
  if (pass.state === "launching" && !pass.conversationId) {
    if (ports.sources.now() - Date.parse(pass.launchedAt!) >= LAUNCH_GRACE_MS) return endLaunch(pass, ports, "launch-failed", sweepIsCurrent);
    return launch(pass, ports, sweepIsCurrent);
  }
  return null;
}
export async function launchCurationIfDue(input: SeatTickCheckInput, ports: CurationPorts): Promise<string | null> {
  const sweepIsCurrent = input.sweepIsCurrent ?? (() => true);
  if (!sweepIsCurrent()) return null;
  // The engines position admits import passes of the synced import only (§4.9).
  const importOnly = !roleMemoryEnabled();
  if (importOnly && !curatableImportId()) return "curation: paused, memory off";
  if (!input.settings.enabled) return "curation: paused, wakes off";
  const eligible: { project: string; wakeAt: number; batch: ReturnType<typeof selectImportBatch> }[] = [];
  let reason = "no designated seat", quietEligible = false, nothingToImport = false;
  // Read every designated project's own delivery stamp before choosing a machine host.
  for (const project of [...new Set([...ports.sources.activeSeats(), input.project].map(canonicalProject))].sort()) {
    // The service project has no board for the run's hidden task, and only the
    // Legatus role may start there. Its scopes travel with the other passes.
    if (isLegatusProject(project)) { if (project === canonicalProject(input.project)) reason = "the service project hosts no curator"; continue; }
    if (!sweepIsCurrent()) return null;
    const host = await hostAdmission(project, ports);
    if (!sweepIsCurrent()) return null;
    if (host.held !== null) { if (project === canonicalProject(input.project)) reason = host.held; continue; }
    const status = await curationStatusCooperatively(project, ports.sources.now(), effectiveCurationSetting(ports.sources.settings(project)));
    if (!sweepIsCurrent()) return null;
    if (!status.active) continue;
    // The engines position hosts only a project with a pending import batch, so a
    // project due for ordinary curation never stands in front of one (§4.9).
    const batch = importOnly ? selectImportBatch(project) : null;
    if (importOnly && !batch) { nothingToImport = true; continue; }
    if (!status.due) { quietEligible = true; continue; }
    eligible.push({ project, wakeAt: host.wakeAt, batch });
  }
  eligible.sort((a, b) => b.wakeAt - a.wakeAt || (a.project < b.project ? -1 : a.project > b.project ? 1 : 0));
  const project = eligible[0]?.project, batch = eligible[0]?.batch ?? null;
  if (!project) return quietEligible ? null : nothingToImport ? "curation: paused, memory off" : `curation: paused, no eligible project: ${reason}`;
  const held = admissionHeld(project, ports, batch ? { importBatch: batch } : null); if (held) return held;
  if (!sweepIsCurrent()) return null;
  const seat = ports.sources.seatFor(project).active;
  const conversation = seat?.conversationId ? ports.sources.registry().conversation(seat.conversationId as `conversation_${string}`) : null;
  const repoDir = repoDirForProject(project, ports.sources) ?? conversation?.generations.at(-1)?.launchProfile.cwd ?? null;
  const pass = claimPass({ project, repoDir, now: ports.sources.now(), setting: effectiveCurationSetting(ports.sources.settings(project)), importOnly });
  return pass ? launch(pass, ports, sweepIsCurrent) : null;
}
export function productionCurationController(sources: SeatTickSources, overrides: Omit<CurationPorts, "sources"> = {}): CurationController {
  const ports = { sources, ...overrides };
  return { reconcile: (project, sweepIsCurrent) => reconcileCuration(project, ports, sweepIsCurrent), launchIfDue: input => launchCurationIfDue(input, ports) };
}
