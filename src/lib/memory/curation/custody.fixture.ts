import fs from "node:fs";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import { procBackend } from "@/lib/proc";
import { captureProcessIdentity } from "@/lib/processIdentity";
import type { ViewerDeploymentStatus } from "@/lib/runtime/contracts";
import { HOT_STATE_AUTHORITY_FILENAME, HOT_STATE_BACKEND } from "@/lib/state/hotStateAuthority";
import { artifactKey } from "@/runtime-host/deploymentArtifacts";
import { defaultSeatTickSources } from "@/lib/monitor/seatTickSources";
import { effectiveSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { emptySeatTickState } from "@/lib/monitor/types";
import { writeSeatTickState } from "@/lib/monitor/seatTickState";
import type { AgentLivenessRecord } from "@/lib/lifecycle/liveness";
import { productionCurationController } from "./run";
import { machinePassAuthority } from "./store";

export const CUSTODY_PROJECT = "scheduled-custody-fixture";
export const CUSTODY_NOW = Date.parse("2026-10-20T12:00:00Z");
const SEAT_SESSION = [8, 4, 4, 4, 12].map(width => "a".repeat(width)).join("-");
/** Native registry writers produce both the seat and scheduled curator receipts.
 * Only the engine invocation and seat liveness provider are fixture ports. */
export function scheduledCustodyFixture(root: string, existing?: { seatId: string; now: number }) {
  const registry = new AgentRegistry(path.join(root, "custody-registry.json"));
  let now = existing?.now ?? CUSTODY_NOW;
  let seatPid = process.pid;
  let enabled = true, curatorEnabled = true, deployment = false, seatAlive = true;
  const register = (sessionId: string, role: "orchestrator" | "curator", attempt: string, pending = false) => {
    const artifactPath = path.join(root, `${sessionId}.jsonl`);
    fs.writeFileSync(artifactPath, "");
    const conversation = registry.ensureConversation("codex", artifactPath, null);
    const begun = registry.beginSpawnRequest({ engine: "codex", cwd: root, accountId: null, role,
      clientAttemptId: attempt, explicitProject: CUSTODY_PROJECT, transport: "structured", conversationId: conversation.id,
      launchProfile: { cwd: root, project: CUSTODY_PROJECT, role: "worker", title: "Scheduled custody fixture" } });
    if (begun.kind !== "created") throw Error("fixture receipt was not created");
    if (pending) return { conversationId: conversation.id, launchId: begun.receipt.launchId, path: artifactPath };
    const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId }, artifactPath, cwd: root,
      accountId: null, launchProfile: begun.receipt.launchProfile, status: "idle", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null });
    if (settled.kind !== "settled") throw Error("fixture receipt was not settled");
    return { conversationId: conversation.id, launchId: begun.receipt.launchId, path: artifactPath };
  };
  const seatId = existing?.seatId ?? register(SEAT_SESSION, "orchestrator", "scheduled-seat-attempt").conversationId;
  const seat = { conversationId: seatId, seatEpoch: 1, designatedAt: new Date(CUSTODY_NOW - 60_000).toISOString(), path: null };
  if (!existing) writeSeatTickState(CUSTODY_PROJECT, { ...emptySeatTickState(), seatEpoch: seat.seatEpoch, lastWakeAt: new Date(now).toISOString() });
  const base = defaultSeatTickSources();
  const sources = { ...base, now: () => now, registry: () => registry,
    settings: (project: string) => ({ ...base.settings(project), enabled, wakeIntervalMinutes: 10, curation: { ...base.settings(project).curation!, enabled: curatorEnabled, intervalHours: 1, updatedAt: new Date(CUSTODY_NOW).toISOString(), setBy: { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null } } }),
    seatFor: () => ({ active: seat, pending: null, history: [] }) as never,
    activeSeats: () => [CUSTODY_PROJECT], pipelines: () => [{ project: CUSTODY_PROJECT, repoDir: root }] as never,
    liveness: async () => [{ conversationId: seatId, host: { state: seatAlive ? "alive" : "gone", pid: seatAlive ? seatPid : null, kind: "structured" }, lifecycle: seatAlive ? "working" : "gone" } as AgentLivenessRecord],
    latestDeployment: (): ReturnType<typeof base.latestDeployment> => ({ state: "ok", value: deployment ? { terminal: false } as ViewerDeploymentStatus : null }),
  };
  let launches = 0, pendingLaunch = false;
  const ports = { archive: () => {}, observe: async () => ({ state: "running" as const }),
    launch: async (body: Record<string, unknown>, authorize: () => void) => {
      authorize(); launches++;
      return { status: 202, body: { state: pendingLaunch ? "starting" : "running", ...register("scheduled-curator", "curator", String(body.clientAttemptId), pendingLaunch) } };
    } };
  const controller = productionCurationController(sources, ports);
  const launchIfDue = (project = CUSTODY_PROJECT) => {
    const settings = effectiveSeatTickSettings(sources.settings(project), now, 600_000);
    return controller.launchIfDue({ project, now, settings } as never);
  };
  const start = async (pending = false) => {
    pendingLaunch = pending;
    await launchIfDue();
    const pass = machinePassAuthority();
    if (!pass?.conversationId) throw Error("scheduled fixture did not launch");
    return { pass, capability: registry.rotateSpawnCapabilityForReceipt(pass.launchId!) };
  };
  return { registry, sources, controller, ports, seat, start, seatId, launchIfDue,
    get launches() { return launches; },
    setNow: (value: number) => { now = value; },
    policy: (value: { enabled?: boolean; curatorEnabled?: boolean; deployment?: boolean; seatAlive?: boolean; seatPid?: number }) => {
      seatPid = value.seatPid ?? seatPid;
      enabled = value.enabled ?? enabled; curatorEnabled = value.curatorEnabled ?? curatorEnabled;
      deployment = value.deployment ?? deployment; seatAlive = value.seatAlive ?? seatAlive;
    } };
}

/** Only the successor's two synthetic processes use fixture probes. The
 * original guard retains the test process identity across the switch. */
export function planSeatTransfer(f: ReturnType<typeof scheduledCustodyFixture>, spyOn: typeof import("bun:test").spyOn) {
  const directory = path.dirname(f.registry.filename);
  const key = "codex:" + SEAT_SESSION;
  const predecessor = captureProcessIdentity(process.pid);
  const owner = { ...predecessor, pid: 90_000_001, startIdentity: "successor-viewer" };
  const native = { ...predecessor, pid: 90_000_002, startIdentity: "successor-seat" };
  const alive = procBackend.pidAlive.bind(procBackend);
  const start = procBackend.processIdentity.bind(procBackend);
  const live = new Map<number, string>();
  const pidProbe = spyOn(procBackend, "pidAlive").mockImplementation(pid => live.has(pid) || alive(pid));
  const startProbe = spyOn(procBackend, "processIdentity").mockImplementation(pid => live.get(pid) ?? start(pid));
  const release = (container: string, digit: string) => ({
    container, revision: digit.repeat(40), endpoint: "http://127.0.0.1:1", image: "fixture",
    artifactEvidence: true, hotStateBackend: HOT_STATE_BACKEND,
  });
  const candidate = release("next", "b"), previous = release("previous", "a");
  const cutAt = CUSTODY_NOW + 30 * 60_000;
  const deployment = { deploymentId: "fixture-transfer", createdAt: new Date(cutAt).toISOString(), revision: candidate.revision,
    previous, candidate, terminal: false, phase: "promoting" } as ViewerDeploymentStatus;
  const evidence = path.join(directory, "deployments", "artifact-evidence");
  const file = path.join(evidence, artifactKey(candidate.container) + ".handoff.json");
  const census = { revision: candidate.revision, predecessor: previous, census: { hosts: { [key]: 3 }, pendingMarkers: {} } };
  const authority = (mode: "fencing" | "sqlite", epoch: number, release: typeof candidate) => {
    const stamp = new Date(f.sources.now()).toISOString();
    fs.writeFileSync(path.join(directory, HOT_STATE_AUTHORITY_FILENAME), JSON.stringify({
      schemaVersion: 1, mode, epoch, releaseRevision: release.revision, updatedAt: stamp,
      activationOwner: epoch === 7 ? predecessor : owner,
      ...(mode === "sqlite" ? { activationReadyAt: stamp, releaseReadyAt: stamp } : {}),
    }));
    fs.writeFileSync(path.join(directory, "viewer-release.json"), JSON.stringify(release));
  };
  return {
    file, key, predecessor, native, deployment,
    [Symbol.dispose]() { startProbe.mockRestore(); pidProbe.mockRestore(); },
    fence() {
      f.setNow(cutAt);
      f.sources.latestDeployment = () => ({ state: "ok", value: deployment });
      f.sources.deployment = id => ({ state: "ok", value: id === deployment.deploymentId ? deployment : undefined });
      fs.mkdirSync(evidence, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ ...census, fenced: false }));
      f.policy({ seatAlive: false });
      f.registry.agentStateWrite(rows => {
        const row = rows.entries[key]!;
        row.status = "dead";
        row.pendingAction = "handoff";
        row.claimEpoch = 3;
        row.structuredHost = { kind: "codex-app-server", endpoint: "fixture", process: null, eventCursor: 0,
          protocolVersion: "1", writerClaimEpoch: 3, releaseHandoffClaimEpoch: 3,
          activeTurnRef: null, pendingAttention: [], activeFlags: [] };
      });
      authority("fencing", 7, previous);
    },
    promote() {
      f.setNow(cutAt + 60_000);
      fs.writeFileSync(file, JSON.stringify({ ...census, fenced: true, fenceEpoch: 7 }));
      live.set(owner.pid, owner.startIdentity);
      authority("sqlite", 8, candidate);
      deployment.phase = "post-promotion-health";
    },
    adopt() {
      f.setNow(cutAt + 120_000);
      deployment.terminal = true;
      deployment.phase = "succeeded";
      live.set(native.pid, native.startIdentity);
      f.registry.agentStateWrite(rows => {
        const row = rows.entries[key]!;
        row.status = "idle";
        row.pendingAction = null;
        row.claimEpoch = 4;
        row.claimOwner = "structured-host:" + JSON.stringify(owner);
        const host = row.structuredHost!;
        host.process = native;
        host.writerClaimEpoch = 4;
        delete host.releaseHandoffClaimEpoch;
      });
      f.policy({ seatAlive: true, seatPid: native.pid });
    },
    nextFence() { authority("fencing", 9, candidate); },
  };
}
