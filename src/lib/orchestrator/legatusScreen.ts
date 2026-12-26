import { readCapacityGauge, type CapacityGauge } from "@/lib/monitor/capacityGovernor";
import { remoteAgents } from "@/lib/links/agentFeed";
import { linkedContext, type LinkedContext } from "@/lib/links/linked";
import { readPeers } from "@/lib/links/state";
import { canonicalProject } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { workerReading } from "@/lib/operator/workerLimitView";
import { defaultSeatTickSettings, readSeatTickSettingsFile } from "@/lib/monitor/seatTickSettings";
import { seatTickSettingsAnswer, type SeatTickSettingsAnswer, type SeatTickSettingsAnswerPorts } from "@/lib/monitor/seatTickSettingsAnswer";
import { seatTickPolicy } from "@/lib/monitor/seatTick";
import { seatRecoveryAlarmView } from "@/lib/monitor/seatRecoveryAlarmRead";
import { peekSeatTickState } from "@/lib/monitor/seatTickState";
import type { SeatQuotaWaitReason } from "@/lib/monitor/types";
import { agentRegistry } from "@/lib/agent/registry";

import { taskRevision, type TaskWithRevision } from "@/lib/tasks/revision";
import { legatusTaskPage } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";

import { localLegatusProject } from "./legatusSeat";
import { activeOrchestratorSeats, orchestratorSeatFor } from "./seats";
import type { OrchestratorSeat } from "./seatRecords";
import type { SeatRecoveryAlarmView } from "./seatRecoveryAlarm";

/*
 * The Legatus screen's one read (docs/design/legatus/build-plan.md, slice 4):
 * the Legatus seat of this installation and one card per orchestrator seat on
 * every machine. Local seats come from the seat store; seats on linked machines
 * come from the agent rows those machines publish. Work is bounded by the
 * number of seats; the page joins each local card with the board read it
 * already holds (the transcript's state, the waiting forms).
 */

export interface LegatusOrchestratorCard {
  /** Canonical project key. */
  project: string;
  conversationId: string | null;
  /** The transcript path of a local seat, for the board's file entry. */
  path: string | null;
  engine: string | null;
  model: string | null;
  /** True for a seat on another machine; its settings change there. */
  remote: boolean;
  /** The other machine's label and install id; null for this machine. */
  machine: string | null;
  install: string | null;
  /** A remote seat's state as its machine last published it. */
  state?: "working" | "waiting" | "done";
  /** Epoch ms of a remote seat's last activity as its machine published it. A
      linked machine publishes no tick, so this is all the order has for it. */
  at?: number;
  /** A local seat's tick as the seat tick itself reads it (the settings route's
      summary answer, expiry applied): the card's order and its control's face.
      Only the owner's read carries it, as only the owner reads the tick settings. */
  tick?: SeatTickSettingsAnswer;
  /** A remote row older than the feed's freshness window. */
  stale?: boolean;
  /** The other machine's own Delegatus, when this machine dials it. */
  url?: string | null;
}

export interface LegatusSeatView {
  conversationId: string | null;
  path: string | null;
  engine: string | null;
  model: string | null;
  designatedAt: string | null;
}

export type LegatusTaskView = Pick<TaskWithRevision, "id" | "project" | "revision" | "text" | "status" | "progress" | "hold" | "dueAt" | "dueTz" | "priority" | "updatedAt">;

function legatusTaskView(task: BoardTask): LegatusTaskView {
  const { id, project, text, status, progress, hold, dueAt, dueTz, priority, updatedAt } = task;
  return { id, project, revision: taskRevision(task), text, status, progress, hold, dueAt, dueTz, priority, updatedAt };
}

/** One open incident: what happened, what Legatus does about it, and the form
    whose answer it waits on. The texts are the detector's own sentences. */
export interface LegatusIncident {
  /** When it was first seen, ISO. */
  since: string;
  what: string;
  doing: string;
  /** The waiting form that holds the fix; null when nothing waits on the operator. */
  form: { reviewId: string; title: string } | null;
}

export interface LegatusScreenRead {
  /** The service project key; null while this installation has no identity yet. */
  project: string | null;
  /** The active Legatus seat; null in the not-started state, and always null
      for a workspace member, whose reach does not include Legatus's project. */
  seat: LegatusSeatView | null;
  /** The caller is the installation's owner: only the owner sees Legatus's
      seat and starts it. A member's screen names the owner and offers no start. */
  owner: boolean;
  /** A designation is under way. */
  pending: boolean;
  /** Last sampled local CPU and RAM, measured in percent against the 75–80% target. */
  capacity?: CapacityGauge | null;
  /** The machine's workers against its default limit. */
  workers: { running: number; limit: number } | null;
  /** Older screen responses omit this field. */
  tasks?: LegatusTaskView[];
  nextTaskAfter?: string;
  /** The open incident. No detector writes one before slice 12a of the build
      plan, so this read leaves it out until then. */
  incident?: LegatusIncident | null;
  orchestrators: LegatusOrchestratorCard[];
  /** The standing block on Legatus's own recovery, as its seat shows it. Owner
      only, like the seat; every board draws it, so Legatus's silence is seen
      from wherever the operator is. Absent when there is none. */
  recoveryAlarm?: SeatRecoveryAlarmView | null;
  quotaWait?: SeatQuotaWaitReason | null;
}

export interface LegatusScreenSources {
  tasks: (project: string, after: string, limit: number) => BoardTask[];
  legatusProject: () => string | null;
  seatFor: (project: string) => { active: OrchestratorSeat | null; pending: OrchestratorSeat | null };
  seats: () => readonly OrchestratorSeat[];
  linked: () => LinkedContext;
  remoteSeats: (project: string) => ReturnType<typeof remoteAgents>;
  peerUrls: () => ReadonlyMap<string, string>;
  capacityGauge: () => CapacityGauge | null;
  machineWorkers: () => { running: number; limit: number } | null;
  /** Opened once per request; the function it returns answers one project's tick summary. */
  ticks: () => (project: string) => SeatTickSettingsAnswer | null;
  /** The recovery alarm standing for this exact Legatus seat, or null. */
  recoveryAlarm?: (project: string, seat: OrchestratorSeat) => SeatRecoveryAlarmView | null;
  quotaWait?: (project: string, seat: OrchestratorSeat) => SeatQuotaWaitReason | null;
}

const GATEWAY_ACTOR = { kind: "gateway", conversationId: null, project: null, seatEpoch: null } as const;

/** The settings file is read once and every seat's summary is cut from that one
    read, with one clock and one policy, so a card costs its persisted row and
    its alarm tail and never a settings read of its own. */
export function seatTickSummaries(
  read: typeof readSeatTickSettingsFile = readSeatTickSettingsFile,
  ports: Pick<SeatTickSettingsAnswerPorts, "now" | "readState" | "records" | "policy"> = {},
): (project: string) => SeatTickSettingsAnswer | null {
  /* An unreadable store leaves the cards without a tick; each control then reads for itself. */
  let file: ReturnType<typeof readSeatTickSettingsFile>;
  try { file = read(); } catch { return () => null; }
  const now = (ports.now ?? Date.now)();
  const policy = ports.policy ? ports.policy() : seatTickPolicy();
  return (project) => {
    try {
      return seatTickSettingsAnswer(project, false, GATEWAY_ACTOR, {
        ...ports, summary: true, skipJournal: true, now: () => now, policy: () => policy,
        settings: (name) => file[name] ?? defaultSeatTickSettings(name),
      });
    } catch { return null; }
  };
}

export const productionLegatusScreenSources: LegatusScreenSources = {
  tasks: legatusTaskPage,
  legatusProject: localLegatusProject,
  seatFor: orchestratorSeatFor,
  seats: activeOrchestratorSeats,
  linked: linkedContext,
  remoteSeats: (project) => remoteAgents(project).filter((row) => row.seat === 1),
  peerUrls: () => new Map(readPeers().peers.filter((peer) => peer.state !== "revoked").map((peer) => [peer.install, peer.url])),
  capacityGauge: readCapacityGauge,
  machineWorkers: () => {
    const reading = workerReading("");
    return { running: reading.runningMachine, limit: reading.machine };
  },
  ticks: seatTickSummaries,
  recoveryAlarm: (project, seat) => seatRecoveryAlarmView({
    project, state: peekSeatTickState(project), seat, registry: agentRegistry(), projectName: "", now: Date.now(),
  }),
  quotaWait: (project, seat) => {
    const alarm = peekSeatTickState(project).quotaAlarm;
    return alarm?.seatEpoch === seat.seatEpoch ? alarm.reason : null;
  },
};

function seatView(seat: OrchestratorSeat): LegatusSeatView {
  return {
    conversationId: seat.conversationId,
    path: seat.path,
    engine: seat.engine ?? null,
    model: seat.model ?? null,
    designatedAt: seat.designatedAt ?? null,
  };
}

/**
 * `allows` is the caller's workspace reach; a project it refuses yields no
 * card, local or remote. `owner` adds what only the operator opens: the peers'
 * addresses and each local seat's tick summary, whose route is the owner's.
 */
export function legatusScreenRead(
  allows: (project: string) => boolean,
  owner: boolean,
  sources: LegatusScreenSources = productionLegatusScreenSources,
  ownerTaskRead = false,
  taskAfter = "",
): LegatusScreenRead {
  const project = sources.legatusProject();
  const held = project && (owner || allows(project)) ? sources.seatFor(project) : null;
  const seats = sources.seats().filter((seat) => !isLegatusProject(seat.project) && allows(canonicalProject(seat.project)));
  const tickOf = owner && seats.length > 0 ? sources.ticks() : () => null;
  const local: LegatusOrchestratorCard[] = seats.map((seat) => {
    const key = canonicalProject(seat.project);
    const tick = tickOf(key);
    return {
      project: key,
      conversationId: seat.conversationId,
      path: seat.path,
      engine: seat.engine ?? null,
      model: seat.model ?? null,
      remote: false,
      machine: null,
      install: null,
      ...(tick ? { tick } : {}),
    };
  });
  const pageSize = 50;
  const tasks = project && owner && ownerTaskRead ? sources.tasks(project, taskAfter, pageSize + 1) : [];
  const context = sources.linked();
  const urls = owner ? sources.peerUrls() : new Map<string, string>();
  const remote: LegatusOrchestratorCard[] = [...context.all].filter(allows).sort().flatMap((key) => sources.remoteSeats(key).map((row) => ({
    project: key,
    conversationId: null,
    path: null,
    engine: row.e || null,
    model: row.m || null,
    remote: true,
    machine: row.peer,
    install: row.install,
    state: row.st,
    at: row.at,
    ...(row.stale ? { stale: true } : {}),
    ...(owner ? { url: urls.get(row.install) ?? null } : {}),
  })));
  return {
    project,
    seat: held?.active ? seatView(held.active) : null,
    owner,
    pending: Boolean(held?.pending),
    /* The machine's count is the owner's; a member reads only their projects' cards. */
    capacity: owner ? safely(sources.capacityGauge) : null,
    workers: owner ? safely(sources.machineWorkers) : null,
    tasks: tasks.slice(0, pageSize).map(legatusTaskView),
    ...(tasks.length > pageSize ? { nextTaskAfter: tasks[pageSize - 1]!.id } : {}),
    orchestrators: [...local, ...remote],
    ...(owner && project && held?.active?.conversationId && sources.recoveryAlarm
      ? { recoveryAlarm: safely(() => sources.recoveryAlarm!(project, held.active!)) } : {}),
    ...(owner && project && held?.active?.conversationId && sources.quotaWait
      ? { quotaWait: safely(() => sources.quotaWait!(project, held.active!)) } : {}),
  };
}

function safely<T>(read: () => T | null): T | null {
  try { return read(); } catch { return null; }
}
