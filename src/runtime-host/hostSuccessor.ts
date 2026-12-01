import { createHash } from "node:crypto";
import path from "node:path";
import { withoutUnsupportedApiCredentialEntries } from "@/lib/environmentIsolation";

import type { ViewerReleaseIdentity } from "@/lib/runtime/contracts";

import { AGENT_REGISTRY_SQLITE_ENV, type AgentRegistryBackendMode } from "./candidateContainer";
import { parkedActivationFile } from "./parkedActivation";
import { SERVING_CONTAINER_PRIORITY } from "./containerPriority";
import { DOCKER_NAMES, type DockerNameSpelling } from "./dockerNames";
import { RUNTIME_HOST_FENCE_PARK_ENV, RUNTIME_HOST_FENCE_WAIT_ENV } from "./fenceWait";

import {
  RUNTIME_HOST_CONTAINER_ENV,
  RUNTIME_HOST_IMAGE_ENV,
  RUNTIME_HOST_REVISION_ENV,
  type RuntimeHostHandoffIntent,
  type RuntimeHostReleaseRecord,
  type RuntimeHostRollbackTarget,
} from "./hostRelease";

export { RUNTIME_HOST_FENCE_PARK_ENV, RUNTIME_HOST_FENCE_WAIT_ENV };

const SUCCESSOR_FENCE_WAIT_MS = 10 * 60_000;
const DOCKER_RESTART_POLICY_STABILITY_MS = 11_000;
export const RUNTIME_HOST_SUCCESSOR_LABEL = "dev.live-log-viewer.runtime-host-successor";
export const RUNTIME_HOST_PREDECESSOR_LABEL = "dev.live-log-viewer.runtime-host-predecessor";
const COMPOSE_PROJECT_LABEL = "dev.live-log-viewer.compose-project";
const COMPOSE_DIRECTORY_LABEL = "dev.live-log-viewer.compose-project-directory";
const SERVICE_PROXY_KEYS_LABEL = "dev.live-log-viewer.service-proxy-keys";
const dockerProxyKeys = new Set(["http", "https", "ftp", "no", "all"].flatMap(protocol => {
  const key = `${protocol}_proxy`;
  return [key, key.toUpperCase()];
}));
const RUNTIME_HOST_GENERATION_ENV = [
  RUNTIME_HOST_FENCE_WAIT_ENV,
  RUNTIME_HOST_FENCE_PARK_ENV,
  RUNTIME_HOST_IMAGE_ENV,
  RUNTIME_HOST_REVISION_ENV,
  RUNTIME_HOST_CONTAINER_ENV,
] as const;

export interface RuntimeHostSuccessorPorts {
  /** Short-lived CLI call against the host Docker daemon. Every mutation this
      module performs is daemon-owned and atomic per call, so the initiating
      process may die between calls without losing the successor. */
  docker(argv: string[]): Promise<string>;
  writeRelease(record: RuntimeHostReleaseRecord): void;
  /** The current durable release record, or null. Recovery reads it to keep
      publication exactly-once across a crash boundary (PR #521). */
  readRelease(): RuntimeHostReleaseRecord | null;
  /** The durable intermediate successor identity (PR #521): written after the
      successor is observably stable and before the predecessor's restart
      policy is disabled. The fenced successor clears it after removing the
      predecessor container. */
  readHandoffIntent(): RuntimeHostHandoffIntent | null;
  writeHandoffIntent(intent: RuntimeHostHandoffIntent): void;
  clearHandoffIntent(): void;
  /** Used after this same port set is handed to successor cleanup. Staging
      itself does not publish a rollback target. */
  readRollbackTarget?(): RuntimeHostRollbackTarget | null;
  writeRollbackTarget?(target: RuntimeHostRollbackTarget): void;
  /** The singleton fence owner (host pid — the runtime-host service runs with
      pid: host), or null when unreadable. */
  fenceOwnerPid(): number | null;
  now?(): string;
  wait?(milliseconds: number): Promise<void>;
  /** #1216: the staging step is the one a deployment reaches last and the one
      an operator can least observe. Every ordered step below names itself here,
      so the host phase logger prints progress instead of a bare action name. */
  reportPhase?(phase: string): void;
}

export interface RuntimeHostHandoffCleanupPorts {
  docker(argv: string[]): Promise<string>;
  readHandoffIntent(): RuntimeHostHandoffIntent | null;
  readRollbackTarget?(): RuntimeHostRollbackTarget | null;
  writeRollbackTarget?(target: RuntimeHostRollbackTarget): void;
  clearHandoffIntent(): void;
}

export interface RuntimeHostGenerationIdentity {
  image: string;
  revision: string;
  container: string;
}

/** How the staged successor waits for the singleton fence at boot (#1216).
    `handoff-budget` is the #518 deployment case: the predecessor has been
    asked to exit, so a bound on the wait is the detector for a hand-over that
    wedges. `parked` is the bootstrap `--stage` case: nothing has asked the
    predecessor to exit and nothing will until the operator runs the
    hand-over, so the bound detects nothing and only converts a deliberately
    waiting container into a ten-minute dockerd restart loop. */
export type RuntimeHostSuccessorFenceWait = "handoff-budget" | "parked";

export interface RuntimeHostSuccessorOptions {
  registryBackendMode?: AgentRegistryBackendMode;
  fenceWait?: RuntimeHostSuccessorFenceWait;
  /** Bootstrap's effective service environment, captured when rendering the plan. */
  bootstrapEnvironment?: {
    predecessorId: string;
    entries: string[];
    composeProjectName?: string;
    clientProxies: string[];
    recordFiles: string[];
    restage?: boolean;
  };
}

export interface RuntimeHostPredecessorIdentity {
  id: string;
  name: string;
  image: string;
}

export function runtimeHostSuccessorName(
  revision: string,
  image: string,
  names: DockerNameSpelling = DOCKER_NAMES,
): string {
  const generation = createHash("sha256").update(image).digest("hex").slice(0, 12);
  return `${names.runtimeHostPrefix}${revision.slice(0, 12)}-${generation}`;
}

/** Complete cleanup only from the successor generation after it owns the
    singleton fence. The durable intent retains the predecessor container id
    across both process exits and machine restarts. */
export async function completeRuntimeHostHandoff(
  generation: RuntimeHostGenerationIdentity,
  ports: RuntimeHostHandoffCleanupPorts,
): Promise<boolean> {
  const intent = ports.readHandoffIntent();
  if (!intent
    || intent.image !== generation.image
    || intent.revision !== generation.revision
    || intent.successorContainer !== generation.container) return false;
  const successorInspection = JSON.parse(await ports.docker(["container", "inspect", generation.container])) as Array<Record<string, unknown>>;
  const successorId = successorInspection[0]?.Id;
  if (intent.predecessorId === generation.container || intent.predecessorId === successorId) {
    throw new Error("runtime-host handoff predecessor matches the active successor");
  }
  if (intent.previousRelease && intent.successorRelease) {
    if (!ports.writeRollbackTarget) throw new Error("runtime-host rollback target store is unavailable");
    const existing = ports.readRollbackTarget?.();
    if (existing && existing.predecessorId !== intent.predecessorId) {
      try { await ports.docker(["container", "rm", "-f", existing.predecessorId]); }
      catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (!/No such container|No such object/i.test(message)) throw error;
      }
    }
    ports.writeRollbackTarget({
      version: 1,
      active: intent.successorRelease,
      previous: intent.previousRelease,
      predecessorId: intent.predecessorId,
      recordedAt: intent.recordedAt,
    });
  } else {
    try { await ports.docker(["container", "rm", "-f", intent.predecessorId]); }
    catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!/No such container|No such object/i.test(message)) throw error;
    }
  }
  ports.clearHandoffIntent();
  return true;
}

interface PredecessorTopology {
  pid: number;
  id: string;
  name: string;
  image: string;
  env: string[];
  cmd: string[];
  imageId: string;
  composeProjectDirectory?: string;
  composeProjectName?: string;
  containerUser: string;
  workingDir: string;
  mounts: ContainerMount[];
  binds: string[];
  groupAdd: string[];
  networkMode: string;
  pidMode: string;
  privileged: boolean;
}

interface ContainerMount {
  Type: string;
  Source: string;
  Destination: string;
  RW: boolean;
}

/** Records are atomically replaced inside a directory shared with the host.
    The deepest mount wins, including a private mount shadowing a shared one. */
export function assertSharedRecordMounts(mounts: ContainerMount[], files: string[], copiedBinds?: string[]): void {
  for (const file of files) {
    const mount = mounts.filter(({ Destination }) => Destination === file || file.startsWith(path.join(Destination, "/")))
      .sort((a, b) => b.Destination.length - a.Destination.length)[0];
    if (!mount || mount.Type !== "bind" || !mount.RW || mount.Source !== mount.Destination || mount.Destination === file) {
      throw new Error(`runtime-host record requires a shared writable directory bind for ${path.basename(file)}`);
    }
    // successorRunArgs replays HostConfig.Binds. An inspected mount created
    // some other way on the predecessor does not establish a successor bind.
    const spec = `${mount.Source}:${mount.Destination}`;
    if (copiedBinds && !copiedBinds.some(bind => bind === spec || bind.startsWith(`${spec}:`))) {
      throw new Error(`runtime-host record bind is not copied to the successor for ${path.basename(file)}`);
    }
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value as string[] : [];
}

export async function runtimeHostImageEnvironment(ports: Pick<RuntimeHostSuccessorPorts, "docker">, image: string): Promise<string[]> {
  const raw = await ports.docker(["image", "inspect", "--format", "{{json .Config.Env}}", image]);
  const entries: unknown = JSON.parse(raw);
  if (entries === null) return [];
  if (!Array.isArray(entries) || !entries.every(entry => typeof entry === "string")) {
    throw new Error("candidate runtime-host image environment is unreadable");
  }
  return entries;
}

export function environmentMap(entries: readonly string[]): Map<string, string> {
  return new Map(entries.map((entry): [string, string] => {
    const separator = entry.indexOf("=");
    return separator < 0 ? [entry, ""] : [entry.slice(0, separator), entry.slice(separator + 1)];
  }));
}

export function runtimeHostFenceIdentity(environment: Map<string, string>, fallbackSocket?: string) {
  const value = (key: string) => environment.get(key.replace("LLV_", "DELEGATUS_")) ?? environment.get(key);
  const socket = value("LLV_RUNTIME_HOST_SOCKET") || fallbackSocket;
  const fence = value("LLV_RUNTIME_HOST_FENCE")?.trim() || (socket ? `${socket}.lock` : undefined);
  return { socket, fence };
}

export function changedEnvironmentKeys(before: string[], after: string[]): string[] {
  const previous = environmentMap(before);
  const next = environmentMap(after);
  return [...new Set([...previous.keys(), ...next.keys()])].filter((key) => previous.get(key) !== next.get(key)).sort();
}

function isEnvironmentEntry(entry: string, key: string): boolean {
  return entry === key || entry.startsWith(`${key}=`);
}

export function serviceEnvironmentEntries(entries: readonly string[]): string[] {
  return withoutUnsupportedApiCredentialEntries(entries).filter((entry) =>
    !RUNTIME_HOST_GENERATION_ENV.some((key) =>
      isEnvironmentEntry(entry, key) || isEnvironmentEntry(entry, key.replace("LLV_", "DELEGATUS_"))));
}

function parseTopology(id: string, pid: number, raw: string): PredecessorTopology {
  const inspected = JSON.parse(raw) as Array<Record<string, unknown>>;
  const container = inspected[0] ?? {};
  const config = (container.Config ?? {}) as Record<string, unknown>;
  const hostConfig = (container.HostConfig ?? {}) as Record<string, unknown>;
  const labels = (config.Labels ?? {}) as Record<string, unknown>;
  const project = labels[COMPOSE_PROJECT_LABEL] ?? labels["com.docker.compose.project"];
  const directory = labels[COMPOSE_DIRECTORY_LABEL] ?? labels["com.docker.compose.project.working_dir"];
  const cmd = stringArray(config.Cmd);
  if (cmd.length === 0) throw new Error("predecessor runtime-host command is unavailable");
  const name = typeof container.Name === "string" ? container.Name.replace(/^\//, "") : "";
  return {
    id,
    name: name || id,
    pid,
    imageId: typeof container.Image === "string" ? container.Image : "",
    ...(typeof project === "string" && project ? { composeProjectName: project } : {}),
    ...(typeof directory === "string" && directory.startsWith("/") ? { composeProjectDirectory: directory } : {}),
    image: typeof config.Image === "string" ? config.Image : "",
    /* PR #521: keep unsupported credentials and predecessor-owned generation
       markers outside the cloned environment. The successor appends one
       authoritative value for every reserved generation key below. */
    env: serviceEnvironmentEntries(stringArray(config.Env)),
    cmd,
    containerUser: typeof config.User === "string" ? config.User : "",
    workingDir: typeof config.WorkingDir === "string" ? config.WorkingDir : "",
    mounts: Array.isArray(container.Mounts) ? container.Mounts : [],
    binds: stringArray(hostConfig.Binds),
    groupAdd: stringArray(hostConfig.GroupAdd),
    networkMode: typeof hostConfig.NetworkMode === "string" ? hostConfig.NetworkMode : "host",
    pidMode: typeof hostConfig.PidMode === "string" ? hostConfig.PidMode : "host",
    privileged: hostConfig.Privileged === true,
  };
}

type PredecessorDiscoveryPorts = Pick<RuntimeHostSuccessorPorts, "docker" | "fenceOwnerPid">;

async function findPredecessor(ports: PredecessorDiscoveryPorts): Promise<PredecessorTopology | null> {
  const ownerPid = ports.fenceOwnerPid();
  if (!ownerPid) return null;
  const listed = await ports.docker(["container", "ls", "--format", "{{.ID}}"]);
  for (const id of listed.split("\n").map((item) => item.trim()).filter(Boolean)) {
    const raw = await ports.docker(["container", "inspect", id]);
    const inspected = JSON.parse(raw) as Array<Record<string, unknown>>;
    const state = (inspected[0]?.State ?? {}) as Record<string, unknown>;
    if (state.Pid === ownerPid && ports.fenceOwnerPid() === ownerPid) return parseTopology(id, ownerPid, raw);
  }
  return null;
}

/** The runtime-host generation that currently owns the singleton fence, named
    so a bootstrap can state exactly which container it is about to stop
    (#1216). `null` means no running generation holds the fence. */
export async function findRuntimeHostPredecessor(
  ports: PredecessorDiscoveryPorts,
): Promise<Pick<PredecessorTopology,
  keyof RuntimeHostPredecessorIdentity | "env" | "imageId" | "mounts" | "binds" | "composeProjectDirectory" | "composeProjectName"
> | null> {
  const predecessor = await findPredecessor(ports);
  return predecessor === null
    ? null
    : {
      id: predecessor.id, name: predecessor.name, image: predecessor.image, imageId: predecessor.imageId, env: predecessor.env,
      mounts: predecessor.mounts, binds: predecessor.binds,
      ...(predecessor.composeProjectName ? { composeProjectName: predecessor.composeProjectName } : {}),
      ...(predecessor.composeProjectDirectory ? { composeProjectDirectory: predecessor.composeProjectDirectory } : {}),
    };
}

function successorEnvironment(
  name: string,
  candidate: ViewerReleaseIdentity,
  entries: string[],
  options: RuntimeHostSuccessorOptions,
): string[] {
  const environment = serviceEnvironmentEntries(entries);
  return [
    ...(options.registryBackendMode === undefined ? environment : environment.filter((entry) =>
      !isEnvironmentEntry(entry, AGENT_REGISTRY_SQLITE_ENV)
      && !isEnvironmentEntry(entry, AGENT_REGISTRY_SQLITE_ENV.replace("LLV_", "DELEGATUS_")))),
    ...(options.registryBackendMode === undefined ? [] : [`${AGENT_REGISTRY_SQLITE_ENV}=${options.registryBackendMode}`]),
    options.fenceWait === "parked"
      ? `${RUNTIME_HOST_FENCE_PARK_ENV}=1`
      : `${RUNTIME_HOST_FENCE_WAIT_ENV}=${SUCCESSOR_FENCE_WAIT_MS}`,
    `${RUNTIME_HOST_IMAGE_ENV}=${candidate.image}`,
    `${RUNTIME_HOST_REVISION_ENV}=${candidate.revision}`,
    `${RUNTIME_HOST_CONTAINER_ENV}=${name}`,
  ];
}

function successorRunArgs(
  name: string,
  candidate: ViewerReleaseIdentity,
  predecessor: PredecessorTopology,
  options: RuntimeHostSuccessorOptions,
): string[] {
  const environment = successorEnvironment(name, candidate, options.bootstrapEnvironment?.entries ?? predecessor.env, options);
  const project = options.bootstrapEnvironment?.composeProjectName ?? predecessor.composeProjectName;
  const proxyKeys = options.bootstrapEnvironment && [...environmentMap(environment).keys()].filter(key => dockerProxyKeys.has(key));
  return [
    "run", "-d",
    "--name", name,
    ...SERVING_CONTAINER_PRIORITY,
    /* dockerd owns the restart policy: the successor waits for the singleton
       fence and survives every client-process death, including this one. */
    "--restart", "unless-stopped",
    /* #1268: dockerd runs this outside the runtime-host Bun process every ten
       seconds. Three missed, generation-matched framed responses make the
       container unhealthy even when its process still reports running. */
    "--health-cmd", "bun-container run scripts/runtime-host-healthcheck.ts",
    "--health-interval", "10s",
    "--health-timeout", "3s",
    "--health-retries", "3",
    "--label", `${RUNTIME_HOST_SUCCESSOR_LABEL}=1`,
    "--label", `${RUNTIME_HOST_PREDECESSOR_LABEL}=${predecessor.id}`,
    ...(project ? ["--label", `${COMPOSE_PROJECT_LABEL}=${project}`] : []),
    ...(predecessor.composeProjectDirectory ? ["--label", `${COMPOSE_DIRECTORY_LABEL}=${predecessor.composeProjectDirectory}`] : []),
    ...(proxyKeys ? ["--label", `${SERVICE_PROXY_KEYS_LABEL}=${proxyKeys.join(",")}`] : []),
    "--label", `dev.live-log-viewer.revision=${candidate.revision}`,
    "--network", predecessor.networkMode,
    "--pid", predecessor.pidMode,
    ...(predecessor.privileged ? ["--privileged"] : []),
    ...(predecessor.containerUser ? ["--user", predecessor.containerUser] : []),
    ...(predecessor.workingDir ? ["--workdir", predecessor.workingDir] : []),
    ...predecessor.groupAdd.flatMap((group) => ["--group-add", group]),
    ...predecessor.binds.flatMap((bind) => ["-v", bind]),
    ...environment.flatMap((entry) => ["-e", entry]),
    candidate.image,
    ...predecessor.cmd,
  ];
}

/** The successor's start identity. A crash-looping container can present two
    "running" snapshots while dockerd restarts it in between (PR #521), so the
    stability gate compares the container id, its restart count, and its
    StartedAt timestamp across the two observations. */
interface SuccessorStartIdentity {
  id: string;
  restartCount: number | null;
  startedAt: string | null;
}

function successorStartIdentity(raw: string): SuccessorStartIdentity {
  const container = ((JSON.parse(raw) as Array<Record<string, unknown>>)[0] ?? {}) as Record<string, unknown>;
  const state = (container.State ?? {}) as Record<string, unknown>;
  return {
    id: typeof container.Id === "string" ? container.Id : "",
    restartCount: typeof container.RestartCount === "number" ? container.RestartCount : null,
    startedAt: typeof state.StartedAt === "string" ? state.StartedAt : null,
  };
}

function successorMatchesGeneration(
  raw: string,
  name: string,
  candidate: ViewerReleaseIdentity,
  options: RuntimeHostSuccessorOptions,
): boolean {
  const inspected = JSON.parse(raw) as Array<Record<string, unknown>>;
  const container = inspected[0] ?? {};
  const config = (container.Config ?? {}) as Record<string, unknown>;
  const labels = (config.Labels ?? {}) as Record<string, unknown>;
  const environment = stringArray(config.Env);
  const hasSingleEntry = (key: string, value: string) => environment.filter((entry) => isEnvironmentEntry(entry, key)).length === 1
    && environment.includes(`${key}=${value}`);
  return config.Image === candidate.image
    && labels[RUNTIME_HOST_SUCCESSOR_LABEL] === "1"
    && labels["dev.live-log-viewer.revision"] === candidate.revision
    && hasSingleEntry(RUNTIME_HOST_IMAGE_ENV, candidate.image)
    && hasSingleEntry(RUNTIME_HOST_REVISION_ENV, candidate.revision)
    && hasSingleEntry(RUNTIME_HOST_CONTAINER_ENV, name)
    && (options.registryBackendMode === undefined
      || hasSingleEntry(AGENT_REGISTRY_SQLITE_ENV, options.registryBackendMode));
}

function encodedPredecessorId(raw: string, successorName: string): string | null {
  const container = ((JSON.parse(raw) as Array<Record<string, unknown>>)[0] ?? {}) as Record<string, unknown>;
  const config = (container.Config ?? {}) as Record<string, unknown>;
  const labels = (config.Labels ?? {}) as Record<string, unknown>;
  const predecessorId = labels[RUNTIME_HOST_PREDECESSOR_LABEL];
  if (typeof predecessorId !== "string"
    || predecessorId.length === 0
    || predecessorId === container.Id
    || predecessorId === successorName) return null;
  return predecessorId;
}

function successorIsReady(
  raw: string,
  name: string,
  candidate: ViewerReleaseIdentity,
  options: RuntimeHostSuccessorOptions,
): boolean {
  const inspected = JSON.parse(raw) as Array<Record<string, unknown>>;
  const state = (inspected[0]?.State ?? {}) as Record<string, unknown>;
  return successorMatchesGeneration(raw, name, candidate, options)
    && state.Status === "running"
    && state.Running === true
    && state.Restarting !== true;
}

/** What the stability gate actually saw, appended to every gate failure so a
    successor that never settles is diagnosable from the message alone (#1216).
    A bare "failed its gate" named neither the state nor the mismatch. */
export function runtimeHostSuccessorObservation(
  raw: string,
  name: string,
  candidate: ViewerReleaseIdentity,
  options: RuntimeHostSuccessorOptions = {},
): string {
  let container: Record<string, unknown>;
  try {
    container = ((JSON.parse(raw) as Array<Record<string, unknown>>)[0] ?? {}) as Record<string, unknown>;
  } catch {
    return "container inspection is unreadable";
  }
  const state = (container.State ?? {}) as Record<string, unknown>;
  const status = typeof state.Status === "string" ? state.Status : "unknown";
  let generation: string;
  try {
    generation = successorMatchesGeneration(raw, name, candidate, options) ? "generation matches" : "generation differs";
  } catch {
    generation = "generation is unreadable";
  }
  const restarting = state.Restarting === true ? ", restarting" : "";
  const restarts = typeof container.RestartCount === "number" ? `, ${container.RestartCount} restarts` : "";
  const exitCode = typeof state.ExitCode === "number" && status !== "running" ? `, exit ${state.ExitCode}` : "";
  return `${generation}, status ${status}${restarting}${restarts}${exitCode}`;
}

/** A resume dockerd refuses reads as a runtime-host state, not as a daemon
    error surfaced from three steps in (#1216). A staged successor that is
    currently `restarting`, or that was removed between staging and a later
    hand-over, is exactly the case an operator hits when they come back to a
    successor they staged earlier, so it gets the same named vocabulary as
    every other gate here. */
async function resumeSuccessorContainer(
  name: string,
  candidate: ViewerReleaseIdentity,
  ports: RuntimeHostSuccessorPorts,
  options: RuntimeHostSuccessorOptions,
): Promise<void> {
  const bootstrap = options.bootstrapEnvironment;
  if (bootstrap) {
    let raw: string | undefined;
    try {
      raw = await ports.docker(["container", "inspect", name]);
    } catch (error) {
      // An interrupted restage can leave only the durable intent. Recreate
      // its named successor while the original predecessor still owns the fence.
      if (!bootstrap.restage || !(error instanceof Error && /no such (container|object)/i.test(error.message))) throw error;
    }
    let parkedId: string | undefined;
    let stopped = false;
    if (raw !== undefined) {
      const [container] = JSON.parse(raw);
      const actual = stringArray(container.Config?.Env);
      if (!successorMatchesGeneration(raw, name, candidate, options)
        || encodedPredecessorId(raw, name) !== bootstrap.predecessorId
        || !actual.includes(`${RUNTIME_HOST_FENCE_PARK_ENV}=1`)
        || typeof container.Id !== "string" || !container.Id || container.Id.startsWith(bootstrap.predecessorId)) {
        throw new Error("staged runtime-host container does not match the planned parked generation");
      }
      const expected = successorEnvironment(name, candidate, bootstrap.entries, options);
      const defaults = await runtimeHostImageEnvironment(ports, candidate.image);
      const serviceKeys = environmentMap(expected);
      const oldProxyKeys: string[] | undefined = container.Config.Labels[SERVICE_PROXY_KEYS_LABEL]?.split(",");
      const changes = changedEnvironmentKeys([...defaults, ...bootstrap.clientProxies, ...expected], actual);
      // A value can stay the same while ownership moves to or from the client.
      // Recreate in that case too, so the immutable label describes the next resume.
      if (oldProxyKeys) {
        for (const key of dockerProxyKeys) {
          if (oldProxyKeys.includes(key) !== serviceKeys.has(key) && !changes.includes(key)) changes.push(key);
        }
      }
      if (!changes.length) {
        await startSuccessorContainer(name, candidate, ports, options);
        // An interrupted replacement may already have retired this exact
        // container. Its immutable environment can match again after an edit.
        const retired = await ports.docker(["exec", container.Id, "sh", "-c",
          'if test -s "$1"; then echo retired; else echo available; fi', "sh", parkedActivationFile(name)]);
        if (retired === "available") return;
        if (retired !== "retired") throw new Error("parked runtime-host activation state is unreadable");
        if (!bootstrap.restage) throw new Error("parked runtime host was retired; run --stage again");
      }
      if (!bootstrap.restage) {
        throw new Error(`staged runtime-host environment differs from the bootstrap plan for keys: ${changes.join(", ")}; run --stage again`);
      }
      const held = environmentMap(actual);
      const planned = environmentMap([...defaults, ...expected]);
      const active = runtimeHostFenceIdentity(held);
      const desired = runtimeHostFenceIdentity(planned);
      if (!active.socket || !active.fence || active.socket !== desired.socket || active.fence !== desired.fence
        || held.has(RUNTIME_HOST_FENCE_PARK_ENV.replace("LLV_", "DELEGATUS_"))) {
        throw new Error("cannot replace a successor whose parked fence identity is unverified");
      }
      parkedId = container.Id;
      stopped = changes.length > 0 && container.State?.Running === false && ["exited", "created"].includes(container.State?.Status);
    }
    const predecessor = await findPredecessor(ports);
    if (!predecessor || predecessor.id !== bootstrap.predecessorId || ports.fenceOwnerPid() !== predecessor.pid) {
      throw new Error("cannot restage after the serving predecessor changed");
    }
    // Until the replacement is running, the serving host is the only generation
    // Docker can recover. The normal stability gate disables restart again.
    await ports.docker(["container", "update", "--restart", "unless-stopped", predecessor.id]);
    if (ports.fenceOwnerPid() !== predecessor.pid) throw new Error("runtime-host predecessor lost the fence before restaging");
    if (parkedId) {
      ports.reportPhase?.("replacing the parked runtime-host successor after a service environment change");
      // The parked process takes the same lock before acquiring the fence
      // and keeps it while serving. Once retired, even a restart cannot win.
      if (stopped) {
        // Docker itself rejects removal if this container starts in between.
        await ports.docker(["container", "rm", parkedId]);
      } else {
        await ports.docker(["exec", parkedId, "bun-container", "/app/src/runtime-host/parkedActivation.ts", name]);
        await ports.docker(["container", "rm", "-f", parkedId]);
      }
    }
    if (ports.fenceOwnerPid() !== predecessor.pid) throw new Error("runtime-host predecessor lost the fence before restaging");
    await ports.docker(successorRunArgs(name, candidate, predecessor, options));
    return;
  }
  await startSuccessorContainer(name, candidate, ports, options);
}

async function startSuccessorContainer(
  name: string,
  candidate: ViewerReleaseIdentity,
  ports: RuntimeHostSuccessorPorts,
  options: RuntimeHostSuccessorOptions,
): Promise<void> {
  try {
    await ports.docker(["container", "start", name]);
  } catch (error) {
    let observation: string;
    try {
      observation = runtimeHostSuccessorObservation(
        await ports.docker(["container", "inspect", name]),
        name,
        candidate,
        options,
      );
    } catch {
      const message = error instanceof Error ? error.message.trim() : "";
      observation = message ? message.slice(0, 200) : "the container is unreadable";
    }
    throw new Error(
      `runtime-host successor container ${name} could not be resumed - ${observation}`,
      { cause: error },
    );
  }
}

/** Two identity-aware observations: both must report the ready running state,
    and the successor's start identity must stay unchanged beyond Docker's
    10-second restart-policy activation threshold. The additional second is a
    scheduling margin. A crash-looping container can report "running" to both
    probes while dockerd restarts it in between (PR #521). */
async function observeStableSuccessor(
  name: string,
  candidate: ViewerReleaseIdentity,
  ports: RuntimeHostSuccessorPorts,
  options: RuntimeHostSuccessorOptions,
): Promise<void> {
  const firstEvidence = await ports.docker(["container", "inspect", name]);
  if (!successorIsReady(firstEvidence, name, candidate, options)) {
    throw new Error(`runtime-host successor container failed its identity or running-state gate - ${runtimeHostSuccessorObservation(firstEvidence, name, candidate, options)}`);
  }
  if (options.bootstrapEnvironment) {
    const [container] = JSON.parse(firstEvidence);
    assertSharedRecordMounts(container.Mounts ?? [], options.bootstrapEnvironment.recordFiles);
  }
  ports.reportPhase?.(`observing runtime-host successor stability for ${Math.round(DOCKER_RESTART_POLICY_STABILITY_MS / 1_000)}s`);
  await (ports.wait ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))))(DOCKER_RESTART_POLICY_STABILITY_MS);
  const stableEvidence = await ports.docker(["container", "inspect", name]);
  if (!successorIsReady(stableEvidence, name, candidate, options)) {
    throw new Error(`runtime-host successor container did not remain stably ready - ${runtimeHostSuccessorObservation(stableEvidence, name, candidate, options)}`);
  }
  const first = successorStartIdentity(firstEvidence);
  const stable = successorStartIdentity(stableEvidence);
  if (first.id !== stable.id || first.restartCount !== stable.restartCount || first.startedAt !== stable.startedAt) {
    throw new Error(`runtime-host successor container restarted between readiness probes - ${runtimeHostSuccessorObservation(stableEvidence, name, candidate, options)}`);
  }
}

async function disablePredecessorRestart(predecessorId: string, ports: RuntimeHostSuccessorPorts): Promise<void> {
  try {
    await ports.docker(["container", "update", "--restart", "no", predecessorId]);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    /* Recovery may run after the crashed predecessor already exited and was
       removed; a missing container can never restart, which is the goal
       state of this step. */
    if (!/No such container|No such object/i.test(message)) throw error;
  }
}

/** Publication is exactly-once across crash boundaries: a retry that finds
    the release record already bound to this successor generation must not
    write it again (PR #521). */
function publishReleaseOnce(name: string, candidate: ViewerReleaseIdentity, ports: RuntimeHostSuccessorPorts): void {
  const current = ports.readRelease();
  if (current && current.image === candidate.image && current.revision === candidate.revision && current.container === name) return;
  ports.writeRelease({
    ...candidate,
    container: name,
    stagedAt: (ports.now ?? (() => new Date().toISOString()))(),
  });
}

/** #518 runtime-host generation handoff, built exclusively from daemon-side
    atomic Docker operations. The runtime-host container runs a baked image
    and Bun loads modules once at boot, so only a successor container created
    from the freshly built candidate image can execute the deployed revision.

    Ordering is the contract:
    1. the candidate image must exist — nothing durable changes otherwise;
    2. the service tag is repointed at the candidate image, so any future
       (re)creation of the compose service boots the deployed revision;
    3. the successor container is created and started by dockerd with a
       restart policy, cloned from the predecessor's topology. Its immutable
       labels bind the original predecessor before the successor can outlive
       the staging process. It waits for the singleton fence, so both
       generations coexist without a second journal writer, and it survives
       the death of every initiating client process — this module never stops,
       kills, or removes the predecessor;
    4. two identity-aware observations prove that the successor remains in its
       running fence-wait state without restarting in between;
    5. the durable handoff intent records the successor and predecessor
       identities (PR #521) — from here on a crash is recovered from the
       intent, never by rediscovering a predecessor through the fence owner,
       which may already be the successor itself;
    6. the predecessor's restart policy is disabled before publication, so a
       stale generation can never boot and claim the candidate record;
    7. the durable release record binds the successor image, revision, and
       container identity after every prerequisite is complete — exactly once;
    8. after the predecessor exits and the successor acquires the fence, the
       successor retains one managed predecessor as the direct rollback target,
       prunes the older target, and clears the handoff intent.
    A failure leaves the predecessor serving and the staging operation
    retryable from its durable deployment phase. */
/** Whether the handoff an intent describes has already finished, judged only
    from its own recorded identity: the successor it names is running, on the
    image it names. That pair is the evidence cleanup would have seen before
    clearing the file itself, so treating it as complete adds no new trust.
    Every other shape — missing container, exited, restarting, or running a
    different image — answers false and keeps the intent's claim. */
async function recordedHandoffAlreadyCompleted(
  intent: RuntimeHostHandoffIntent,
  ports: Pick<RuntimeHostSuccessorPorts, "docker">,
): Promise<boolean> {
  let raw: string;
  try {
    raw = await ports.docker(["container", "inspect", intent.successorContainer]);
  } catch {
    return false;
  }
  let container: Record<string, unknown>;
  try {
    container = ((JSON.parse(raw) as Array<Record<string, unknown>>)[0] ?? {}) as Record<string, unknown>;
  } catch {
    return false;
  }
  const state = (container.State ?? {}) as Record<string, unknown>;
  if (state.Running !== true || state.Restarting === true) return false;
  const config = (container.Config ?? {}) as Record<string, unknown>;
  return config.Image === intent.image;
}

export async function stageRuntimeHostSuccessorContainer(
  candidate: ViewerReleaseIdentity,
  runtimeHostImageTag: string,
  ports: RuntimeHostSuccessorPorts,
  options: RuntimeHostSuccessorOptions = {},
): Promise<{ successorContainer: string }> {
  const name = runtimeHostSuccessorName(candidate.revision, candidate.image);
  const phase = ports.reportPhase ?? (() => {});
  const intent = ports.readHandoffIntent();
  const exactIntent = intent
    && intent.revision === candidate.revision
    && intent.image === candidate.image
    && intent.successorContainer === name;
  const plannedPredecessor = options.bootstrapEnvironment?.predecessorId;
  if (exactIntent && plannedPredecessor && intent.predecessorId !== plannedPredecessor) {
    throw new Error("recorded runtime-host predecessor differs from the bootstrap plan");
  }
  if (intent && !exactIntent) {
    /* A completed handoff can still leave its intent behind: cleanup only
       clears the file when it runs from the matching successor generation, so
       any deployment that never reached that step abandons one. The next
       deployment then read a foreign intent and refused forever — the promote
       wedged at host-handoff, its record stayed active, and every later deploy
       was answered `busy` while the host sat a revision behind (#1412).
       An abandoned intent is recognised by its own successor already running
       that exact image: the handoff it describes is finished, so the file is
       history and is cleared here rather than blocking a new generation.
       Anything less than a running successor on the recorded image is left
       untouched and still refuses — an intent whose handoff did NOT complete
       must keep its claim, since clearing that one would strand a predecessor. */
    if ((plannedPredecessor && intent.predecessorId === plannedPredecessor) || !await recordedHandoffAlreadyCompleted(intent, ports)) {
      throw new Error("runtime-host handoff intent is owned by another generation");
    }
    phase(`clearing an abandoned handoff intent for ${intent.revision}: its successor is already serving`);
    ports.clearHandoffIntent();
  }
  phase("tagging the runtime-host successor image");
  await ports.docker(["image", "inspect", candidate.image]);
  await ports.docker(["tag", candidate.image, runtimeHostImageTag]);
  if (exactIntent) {
    /* PR #521 crash recovery: the previous staging died between recording the
       intent and clearing it. The predecessor may have exited and the
       successor may already own the singleton fence, so fence-owner
       predecessor discovery is forbidden here — it would select, disable,
       and exit the successor itself. Both identities come from the intent. */
    phase("resuming the recorded runtime-host successor container");
    await resumeSuccessorContainer(name, candidate, ports, options);
    await observeStableSuccessor(name, candidate, ports, options);
    phase("disabling the runtime-host predecessor restart policy");
    await disablePredecessorRestart(intent.predecessorId, ports);
    phase("publishing the runtime-host release record");
    publishReleaseOnce(name, candidate, ports);
    return { successorContainer: name };
  }
  phase("locating the runtime-host predecessor container");
  const predecessor = await findPredecessor(ports);
  if (!predecessor) throw new Error("runtime-host predecessor container is unavailable for successor staging");
  if (plannedPredecessor && predecessor.id !== plannedPredecessor) {
    throw new Error("runtime-host predecessor changed after the bootstrap plan");
  }
  let predecessorId = predecessor.id;
  const previousRelease = ports.readRelease();
  try {
    phase("creating the runtime-host successor container");
    await ports.docker(successorRunArgs(name, candidate, predecessor, options));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    /* A same-attempt leftover may be reused only after its complete immutable
       generation identity matches. A stale or foreign collision must stay
       stopped so it can never acquire the singleton fence. */
    if (!/is already in use|Conflict/.test(message)) throw error;
    const collision = await ports.docker(["container", "inspect", name]);
    if (!successorMatchesGeneration(collision, name, candidate, options)) {
      throw new Error("runtime-host successor container failed its identity or running-state gate");
    }
    const encoded = encodedPredecessorId(collision, name);
    if (!encoded) throw new Error("runtime-host successor container lacks durable predecessor identity");
    if (plannedPredecessor && encoded !== plannedPredecessor) {
      throw new Error("staged runtime-host predecessor differs from the bootstrap plan");
    }
    predecessorId = encoded;
    phase("resuming a same-attempt runtime-host successor container");
    await resumeSuccessorContainer(name, candidate, ports, options);
  }
  await observeStableSuccessor(name, candidate, ports, options);
  phase("recording the runtime-host handoff intent");
  const recordedAt = (ports.now ?? (() => new Date().toISOString()))();
  ports.writeHandoffIntent({
    revision: candidate.revision,
    image: candidate.image,
    successorContainer: name,
    predecessorId,
    ...(previousRelease ? {
      previousRelease,
      successorRelease: { ...candidate, container: name, stagedAt: recordedAt },
    } : {}),
    recordedAt,
  });
  phase("disabling the runtime-host predecessor restart policy");
  await disablePredecessorRestart(predecessorId, ports);
  phase("publishing the runtime-host release record");
  publishReleaseOnce(name, candidate, ports);
  return { successorContainer: name };
}
