#!/usr/bin/env bun
import { withoutUnsupportedApiCredentials } from "../src/lib/environmentIsolation";
/* #1216 runtime-host bootstrap — the path onto a new revision that does NOT
   require a promote to have already succeeded.
 *
 * A deployment only replaces the runtime host in its `host-handoff` phase,
 * which is downstream of `promoting`. So a promote defect pins the host to the
 * revision carrying that defect, and the repair cannot be delivered by the
 * mechanism it repairs. This entry point runs on the HOST with `bun`, from a
 * checkout of the revision being installed, and drives the same #518 staging
 * the deployment would have driven.
 *
 * Modes, in ascending order of what they touch:
 *   (default)     render the plan and exit; nothing on the machine changes
 *   --stage       build or refresh the parked successor while the predecessor serves
 *   --hand-over   --stage, then stop the predecessor so the successor takes
 *                 the singleton fence
 *
 * The plan is always rendered first, and it names the one container a
 * hand-over stops and the containers it never touches. Viewer releases, the
 * structured and engine hosts inside them, and every live agent session keep
 * running across all three modes.
 */

/* FIRST, and before every other import: the claim has to precede the modules
   below, which resolve the operator's state directory while they load (#1905).
   See `src/lib/state/owner/tool.ts`. */
import "../src/lib/state/owner/tool";

import fs from "node:fs";
import path from "node:path";

import { APP_DIR, LEGACY_APP_DIR, appDirIn } from "../bin/appDir.mjs";
import { STAGING_STATE_DIRNAME } from "../src/lib/staging";
import type { ViewerReleaseIdentity } from "../src/lib/runtime/contracts";
import { ensureCanonicalMirror, resolveCanonicalRevision } from "../src/runtime-host/canonicalMirror";
import { tryLockFenceExclusive } from "../src/runtime-host/fenceLock";
import { DOCKER_NAMES, runtimeHostServiceImageTag } from "../src/runtime-host/dockerNames";
import {
  executeRuntimeHostBootstrap,
  planRuntimeHostBootstrap,
  renderRuntimeHostBootstrapPlan,
  runtimeHostBootstrapRefusal,
  type RuntimeHostBootstrapMode,
} from "../src/runtime-host/hostBootstrap";
import {
  clearRuntimeHostHandoffIntent,
  readRuntimeHostHandoffIntent,
  readRuntimeHostRelease,
  runtimeHostHandoffIntentFile,
  runtimeHostReleaseFile,
  runtimeHostRollbackTargetFile,
  runtimeHostRollbackIntentFile,
  writeRuntimeHostHandoffIntent,
  writeRuntimeHostRelease,
} from "../src/runtime-host/hostRelease";
import {
  assertSharedRecordMounts,
  changedEnvironmentKeys,
  environmentMap,
  findRuntimeHostPredecessor,
  runtimeHostImageEnvironment,
  runtimeHostFenceIdentity,
  serviceEnvironmentEntries,
  stageRuntimeHostSuccessorContainer,
} from "../src/runtime-host/hostSuccessor";

const USAGE = "usage: bun scripts/bootstrap-runtime-host.ts [origin/main|<40-hex sha>] [--stage|--hand-over]";

const defaultConfigDir = process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || "", ".config");
const stateDir = process.env.LLV_STATE_DIR || path.join(appDirIn(defaultConfigDir), "state");
const deploymentDir = path.join(stateDir, "deployments");
const mirrorDir = path.join(deploymentDir, "canonical.git");
const canonicalRemote = process.env.LLV_VIEWER_CANONICAL_REMOTE || "https://github.com/Latand/delegatus.git";
const socketDirectory = process.env.LLV_STATE_DIR || (process.env.LLV_CONFIG_DIR ? path.join(process.env.LLV_CONFIG_DIR, "state") : stateDir);
const runtimeSocket = process.env.LLV_RUNTIME_HOST_SOCKET || path.join(socketDirectory, "runtime-host.sock");
const runtimeFence = process.env.LLV_RUNTIME_HOST_FENCE?.trim() || `${runtimeSocket}.lock`;
const runtimeHostImageTag = process.env.LLV_RUNTIME_HOST_IMAGE_TAG || runtimeHostServiceImageTag();
const stableEndpoint = `http://127.0.0.1:${Number(process.env.LLV_VIEWER_PORT || 8898)}`;
const PREDECESSOR_STOP_GRACE_SECONDS = 40;

export function parseArguments(argv: string[]): { revision: string; mode: RuntimeHostBootstrapMode } {
  let revision: string | null = null;
  let mode: RuntimeHostBootstrapMode = "plan";
  for (const argument of argv) {
    if (argument === "--stage") { mode = "stage"; continue; }
    if (argument === "--hand-over") { mode = "hand-over"; continue; }
    if (argument.startsWith("-")) throw new Error(`unsupported option ${argument}\n${USAGE}`);
    if (revision !== null) throw new Error(`only one revision may be given\n${USAGE}`);
    revision = argument;
  }
  const requested = revision ?? "origin/main";
  if (requested !== "origin/main" && !/^[0-9a-f]{40}$/.test(requested)) {
    throw new Error(`invalid revision: use origin/main or a full lowercase commit SHA\n${USAGE}`);
  }
  return { revision: requested, mode };
}

async function command(argv: string[], options: { cwd?: string; timeoutMs?: number; stdin?: Blob; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const command = options.timeoutMs === undefined ? argv : ["/usr/bin/setsid", "--wait", ...argv];
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    stdin: options.stdin,
    stdout: "pipe",
    stderr: "pipe",
    env: withoutUnsupportedApiCredentials(options.env ?? process.env),
  });
  const output = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ] as const);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = options.timeoutMs === undefined ? null : new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), options.timeoutMs);
  });
  const result = timeout ? await Promise.race([output, timeout]) : await output;
  let stdout: string;
  let stderr: string;
  let code: number;
  if (result === "timeout") {
    try { process.kill(-child.pid, "SIGKILL"); } catch {
      try { child.kill("SIGKILL"); } catch { /* the command already exited */ }
    }
    [stdout, stderr, code] = await output;
    stderr = `command timed out after ${Math.round(options.timeoutMs! / 1_000)}s${stderr.trim() ? `\n${stderr.trim()}` : ""}`;
  } else {
    if (timer) clearTimeout(timer);
    [stdout, stderr, code] = result;
  }
  if (code !== 0) throw new Error((stderr.trim() || `${argv[0]} failed`).slice(0, 1000));
  return stdout.trim();
}

/** The image build is the one step that runs for minutes, so its progress goes
    to the operator's terminal instead of into a buffer they only see if it
    fails. */
async function streamedCommand(argv: string[]): Promise<void> {
  const child = Bun.spawn(argv, {
    stdout: "inherit",
    stderr: "inherit",
    env: withoutUnsupportedApiCredentials(process.env),
  });
  if (await child.exited !== 0) throw new Error(`${argv[0]} failed`);
}

function log(line: string): void {
  console.error(`[runtime-host bootstrap] ${line}`);
}

async function docker(argv: string[]): Promise<string> {
  return command(["docker", ...argv]);
}

async function containerPid(container: string): Promise<number | null> {
  try {
    const raw = await docker(["container", "inspect", "--format", "{{.State.Pid}}", container]);
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function fenceOwnerPid(): number | null {
  try {
    const owner = JSON.parse(fs.readFileSync(runtimeFence, "utf8")) as { pid?: unknown };
    return Number.isInteger(owner.pid) && (owner.pid as number) > 0 ? owner.pid as number : null;
  } catch {
    return null;
  }
}

async function imageExists(image: string): Promise<boolean> {
  try { await docker(["image", "inspect", image]); return true; }
  catch { return false; }
}

/** The same build a deployment runs, from a clean canonical worktree, minus
    everything a Viewer candidate needs and a runtime-host generation does not:
    no candidate container, no candidate port, no MCP runtime staging, and no
    change to the Viewer release target. */
async function buildRuntimeHostImage(revision: string, image: string): Promise<void> {
  const runtimeHome = process.env.HOME?.trim();
  if (!runtimeHome || !path.isAbsolute(runtimeHome)) {
    throw new Error("HOME must be an absolute path before building a runtime-host image");
  }
  if (await imageExists(image)) {
    log(`reusing the existing image for ${revision}`);
    return;
  }
  const sourceDir = path.join(deploymentDir, `runtime-host-bootstrap-${revision}`, "source");
  fs.rmSync(path.dirname(sourceDir), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(sourceDir), { recursive: true, mode: 0o700 });
  await command(["git", "--git-dir", mirrorDir, "worktree", "prune"]);
  await command(["git", "--git-dir", mirrorDir, "worktree", "add", "--detach", sourceDir, revision]);
  try {
    log(`building the runtime-host image for ${revision}; this takes several minutes`);
    await streamedCommand([
      "docker", "build", "--pull",
      "--build-arg", `LLV_RUNTIME_HOME=${runtimeHome}`,
      "--label", `dev.live-log-viewer.revision=${revision}`,
      "-t", image, sourceDir,
    ]);
  } finally {
    try { await command(["git", "--git-dir", mirrorDir, "worktree", "remove", "--force", sourceDir]); }
    catch { fs.rmSync(sourceDir, { recursive: true, force: true }); }
  }
}

// The original Compose launch pins the mounted home, socket, deployment target
// and activation switches. A bootstrap shell may not have those exports.
const runtimeSettings = [
  "HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_CONFIG_DIR", "LLV_UID", "LLV_GID",
  "LLV_DOCKER_GID", "LLV_RUNTIME_EVENTS", "LLV_RUNTIME_LEGACY_SCHEDULER",
  "LLV_RUNTIME_JOURNAL", "LLV_VIEWER_DEPLOYMENTS",
  "LLV_VIEWER_DEPLOY_ADAPTER", "LLV_VIEWER_DEPLOY_TARGET", "LLV_VIEWER_PORT",
  "LLV_ALLOW_LEGACY_VIEWER",
];

// Compose records its interpolation inputs separately from the file-owned
// telemetry settings. Its environment map wins even for an empty override.
const composeOverrides = ["DO_NOT_TRACK_OVERRIDE", "DELEGATUS_TELEMETRY_OVERRIDE", "LLV_TRANSCRIBE_BACKEND"];

async function bootstrapServiceEnvironment(
  predecessor: NonNullable<Awaited<ReturnType<typeof findRuntimeHostPredecessor>>>,
  shell: Readonly<Record<string, string | undefined>>,
) {
  const previous = environmentMap(predecessor.env);
  const configDir = previous.get("LLV_CONFIG_DIR") || shell.DELEGATUS_CONFIG_DIR || shell.LLV_CONFIG_DIR || appDirIn(defaultConfigDir);
  const defaultFile = path.join(configDir, "service.env");
  const override = shell.DELEGATUS_ENV_FILE || shell.LLV_ENV_FILE;
  const selected = override || previous.get("LLV_ENV_FILE") || defaultFile;
  const projectDir = predecessor.composeProjectDirectory;
  if (!override && !path.isAbsolute(selected) && !projectDir) {
    throw new Error("relative runtime-host env file has no recorded Compose project directory; set DELEGATUS_ENV_FILE");
  }
  const file = path.resolve(override ? process.cwd() : projectDir || process.cwd(), selected);
  const required = Boolean(override) || selected !== defaultFile;
  const service = {
    image: "scratch",
    env_file: [{ path: file.replaceAll("$", () => "$$"), required }],
  };
  const model = JSON.stringify({ services: { bootstrap: service } });
  const projectName = predecessor.composeProjectName || shell.COMPOSE_PROJECT_NAME;
  // Keep the install's .env interpolation context while it exists. A
  // retired checkout is only required to resolve a recorded relative path.
  const cwd = !override && projectDir && (!path.isAbsolute(selected) || fs.existsSync(projectDir))
    ? projectDir : undefined;
  async function render(name: string): Promise<Record<string, string | null>> {
    try {
      const raw = await command(["docker", "compose", "-p", name, "-f", "-", "config", "--format", "json"], {
        cwd, stdin: new Blob([model]), env: { ...process.env, COMPOSE_PROJECT_NAME: name },
      });
      // Compose escapes literal dollars for re-interpolation of rendered config.
      return JSON.parse(raw.replaceAll("$$", () => "$")).services.bootstrap.environment ?? {};
    } catch {
      throw new Error("could not resolve the runtime-host service env file with Docker Compose");
    }
  }
  const configured = await render(projectName || "bootstrap-a");
  if (!projectName) {
    // Legacy successors have no project label. Let Compose evaluate quoting
    // and indirect references, and only require the launch name if it matters.
    const alternate = await render("bootstrap-b");
    if (Object.keys(configured).length !== Object.keys(alternate).length
      || Object.keys(configured).some(key => configured[key] !== alternate[key])) {
      throw new Error("set COMPOSE_PROJECT_NAME to the original launch project to resolve the runtime-host service env file");
    }
  }
  const settings = new Map<string, string>();
  for (const [key, value] of Object.entries(configured)) {
    if (value !== null) settings.set(key, value);
  }
  for (const key of [...runtimeSettings, ...composeOverrides]) {
    const alias = key.replace(/^LLV_/, "DELEGATUS_");
    const value = previous.get(alias) ?? previous.get(key);
    if (value !== undefined) {
      settings.delete(alias);
      settings.set(key, value);
    }
  }
  const active = runtimeHostFenceIdentity(previous, runtimeSocket);
  if (!path.isAbsolute(runtimeSocket) || !path.isAbsolute(runtimeFence) || active.socket !== runtimeSocket || active.fence !== runtimeFence) {
    throw new Error("runtime-host predecessor socket or fence differs from the monitored endpoint");
  }
  // Pin the socket even on older installs that derived it from HOME or state.
  if (!settings.has("LLV_RUNTIME_HOST_SOCKET")) settings.set("LLV_RUNTIME_HOST_SOCKET", runtimeSocket);
  if (!settings.has("LLV_RUNTIME_HOST_FENCE") && active.fence !== `${runtimeSocket}.lock`) settings.set("LLV_RUNTIME_HOST_FENCE", runtimeFence);
  settings.delete("DELEGATUS_ENV_FILE");
  settings.set("LLV_ENV_FILE", file);
  return { projectName, entries: serviceEnvironmentEntries(Array.from(settings, ([key, value]) => `${key}=${value}`)) };
}

// Docker applies the selected daemon's client proxy settings above image
// defaults and below explicit -e entries. Compare them without passing -e.
async function clientProxyEntries(shell: Readonly<Record<string, string | undefined>>, docker: RuntimeHostDocker): Promise<string[]> {
  const directory = shell.DOCKER_CONFIG || (shell.HOME && path.join(shell.HOME, ".docker"));
  if (!directory) return [];
  let proxies: Record<string, Record<string, string>> | undefined;
  try {
    proxies = JSON.parse(fs.readFileSync(path.join(directory, "config.json"), "utf8")).proxies;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("could not read Docker client proxy configuration");
  }
  if (!proxies) return [];
  let config = proxies.default;
  if (Object.keys(proxies).some(key => key !== "default")) {
    const endpoint = await docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
    config = proxies[endpoint] ?? config;
  }
  return ["http", "https", "ftp", "no", "all"].flatMap(protocol => {
    const value = config?.[`${protocol}Proxy`];
    const key = `${protocol}_proxy`;
    return value ? [`${key}=${value}`, `${key.toUpperCase()}=${value}`] : [];
  });
}

// Pin the writer and reader to the same physical parent even if the host
// uses a configuration directory alias. The durable writer creates missing
// directories, and replaces the final directory entry by atomic rename.
function physicalDirectory(directory: string): string {
  try {
    return fs.realpathSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || fs.lstatSync(directory, { throwIfNoEntry: false })) throw error;
    return path.join(physicalDirectory(path.dirname(directory)), path.basename(directory));
  }
}

type RuntimeHostDocker = Parameters<typeof findRuntimeHostPredecessor>[0]["docker"];

function predecessorStateDirectory(environment: Map<string, string>): string {
  const override = environment.get("DELEGATUS_STATE_DIR") ?? environment.get("LLV_STATE_DIR");
  if (override) return override;
  const home = environment.get("HOME");
  const config = environment.get("XDG_CONFIG_HOME") || (home && path.join(home, ".config"));
  if (!config || !path.isAbsolute(config)) throw new Error("cannot resolve runtime-host predecessor state directory");
  const appDir = appDirIn(config);
  const preferred = path.join(config, APP_DIR);
  const legacy = path.join(config, LEGACY_APP_DIR);
  // The serving process may have cached either name before the other appeared.
  if (fs.statSync(preferred, { throwIfNoEntry: false })?.isDirectory()
    && fs.statSync(legacy, { throwIfNoEntry: false })?.isDirectory()
    && fs.realpathSync(preferred) !== fs.realpathSync(legacy)) {
    throw new Error("runtime-host predecessor default state directory is ambiguous");
  }
  const staging = environment.get("DELEGATUS_STAGING") ?? environment.get("LLV_STAGING");
  return path.join(appDir, staging === "1" ? STAGING_STATE_DIRNAME : "state");
}

export async function prepareRuntimeHostBootstrap(
  target: { mode: RuntimeHostBootstrapMode; revision: string; image: string; stableEndpoint: string },
  ports: Parameters<typeof findRuntimeHostPredecessor>[0],
  shell: Readonly<Record<string, string | undefined>> = process.env,
) {
  const inspected = await findRuntimeHostPredecessor(ports);
  const service = inspected ? await bootstrapServiceEnvironment(inspected, shell) : undefined;
  const serviceEnvironment = environmentMap(service?.entries ?? []);
  const records = {
    release: runtimeHostReleaseFile(), handoff: runtimeHostHandoffIntentFile(),
    rollback: runtimeHostRollbackTargetFile(), rollbackIntent: runtimeHostRollbackIntentFile(),
  };
  let clientProxies: string[] = [];
  let defaults: string[] | null = [];
  if (inspected) {
    try {
      defaults = await runtimeHostImageEnvironment(ports, target.image);
    } catch (error) {
      if (!(error instanceof Error && /no such (image|object)/i.test(error.message))) throw error;
      defaults = null;
    }
    if (defaults && serviceEnvironmentEntries(defaults).length !== defaults.length) {
      throw new Error("candidate runtime-host image contains reserved environment entries");
    }
    const effective = new Map([...environmentMap(defaults ?? []), ...serviceEnvironment]);
    const { socket, fence } = runtimeHostFenceIdentity(effective);
    if (socket !== runtimeSocket || fence !== runtimeFence) {
      throw new Error("runtime-host successor socket or fence differs from the serving predecessor");
    }
    // Bootstrap and the booted adapter must address the same durable records
    // even when the service file changes the default state directory.
    const previous = environmentMap(inspected.env);
    for (const [key, record, defaultName] of [
      ["LLV_RUNTIME_HOST_RELEASE_TARGET", "release", "runtime-host-release.json"],
      ["LLV_RUNTIME_HOST_HANDOFF_INTENT_TARGET", "handoff", "runtime-host-handoff-intent.json"],
      ["LLV_RUNTIME_HOST_ROLLBACK_TARGET", "rollback", "runtime-host-rollback-target.json"],
      ["LLV_RUNTIME_HOST_ROLLBACK_INTENT_TARGET", "rollbackIntent", "runtime-host-rollback-intent.json"],
    ] as const) {
      const alias = key.replace("LLV_", "DELEGATUS_");
      const selected = effective.get(alias) ?? effective.get(key);
      const installed = (previous.get(alias) ?? previous.get(key))
        || path.join(predecessorStateDirectory(previous), defaultName);
      const filename = records[record];
      if (!path.isAbsolute(filename)) throw new Error(`runtime-host record must be absolute for ${key}`);
      const physical = path.join(physicalDirectory(path.dirname(filename)), path.basename(filename));
      if ([selected, installed].some(value => value && value !== filename && value !== physical)) {
        throw new Error(`runtime-host record location differs from bootstrap for ${key}`);
      }
      if (fs.lstatSync(physical, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`runtime-host record is a symbolic link for ${key}`);
      }
      records[record] = physical;
      serviceEnvironment.set(effective.has(alias) ? alias : key, physical);
    }
    assertSharedRecordMounts(inspected.mounts, Object.values(records), inspected.binds);
    if (defaults) clientProxies = await clientProxyEntries(shell, ports.docker);
  }
  const entries = Array.from(serviceEnvironment, ([key, value]) => `${key}=${value}`);
  const plan = planRuntimeHostBootstrap({
    ...target,
    predecessor: inspected && { id: inspected.id, name: inspected.name, image: inspected.image },
    imageDefaultsPending: defaults === null,
    changedEnvironmentKeys: inspected && defaults ? changedEnvironmentKeys(inspected.env, [...defaults, ...clientProxies, ...entries]) : [],
  });
  const bootstrapEnvironment = inspected && service ? {
    predecessorId: inspected.id, composeProjectName: service.projectName,
    clientProxies, entries, recordFiles: Object.values(records),
    restage: target.mode === "stage",
  } : undefined;
  return { plan, bootstrapEnvironment, records };
}

async function main(): Promise<number> {
  const { revision: requested, mode } = parseArguments(process.argv.slice(2));
  const revision = await resolveCanonicalRevision(
    requested,
    { mirrorDir, remote: canonicalRemote },
    {
      run: (argv, options) => command(argv, options),
      ensureMirror: requireCompleteHistory => ensureCanonicalMirror({ deploymentDir, mirrorDir, remote: canonicalRemote },
        { run: (argv, options) => command(argv, options) }, requireCompleteHistory),
    },
  );
  // Stage and hand-over must not race a replacement of the parked container.
  if (mode === "plan") return bootstrap(revision, mode);
  const fd = fs.openSync(deploymentDir, "r");
  try {
    if (!tryLockFenceExclusive({ fd, filename: deploymentDir })) throw new Error("another runtime-host bootstrap is active");
    return await bootstrap(revision, mode);
  } finally {
    fs.closeSync(fd);
  }
}

async function bootstrap(revision: string, mode: RuntimeHostBootstrapMode): Promise<number> {
  const image = `${DOCKER_NAMES.imageRepository}:hostboot-${revision}`;
  const prepare = () => prepareRuntimeHostBootstrap({ mode, revision, image, stableEndpoint }, { docker, fenceOwnerPid });
  let { plan, bootstrapEnvironment, records } = await prepare();
  console.log(renderRuntimeHostBootstrapPlan(plan));
  const refusal = runtimeHostBootstrapRefusal(plan);
  if (refusal) {
    log(`refused: ${refusal}`);
    return 1;
  }
  if (mode === "plan") {
    log("plan only; nothing on this machine has changed");
    log("re-run with --stage to create the successor, or --hand-over to also stop the predecessor");
    return 0;
  }
  const currentRelease = readRuntimeHostRelease(records.release);
  log(`the durable runtime-host release record currently names ${currentRelease?.revision ?? "no staged generation"}`);
  await buildRuntimeHostImage(revision, image);
  if (plan.imageDefaultsPending) {
    const final = await prepare();
    if (final.plan.imageDefaultsPending || final.plan.predecessor?.id !== plan.predecessor?.id) {
      throw new Error("could not finalize the bootstrap plan for the built image and original predecessor");
    }
    ({ plan, bootstrapEnvironment, records } = final);
    console.log(renderRuntimeHostBootstrapPlan(plan));
  }
  const candidate: ViewerReleaseIdentity = {
    revision,
    image,
    container: plan.successorContainer,
    endpoint: stableEndpoint,
  };
  const outcome = await executeRuntimeHostBootstrap(plan, candidate, {
    stageSuccessor: (target) => stageRuntimeHostSuccessorContainer(target, runtimeHostImageTag, {
      docker,
      writeRelease: (record) => writeRuntimeHostRelease(record, records.release),
      readRelease: () => readRuntimeHostRelease(records.release),
      readHandoffIntent: () => readRuntimeHostHandoffIntent(records.handoff),
      writeHandoffIntent: (intent) => writeRuntimeHostHandoffIntent(intent, records.handoff),
      clearHandoffIntent: () => clearRuntimeHostHandoffIntent(records.handoff),
      fenceOwnerPid,
      reportPhase: (phase) => log(phase),
    }, {
      /* #1216: the operator decides when the hand-over happens, and it may be
         hours after the staging. A deployment's bounded fence wait would exit
         this successor at its budget and let dockerd restart-loop the very
         container the runbook calls idle. */
      fenceWait: "parked",
      bootstrapEnvironment,
    }),
    stopPredecessor: async (predecessorId) => {
      await docker(["container", "stop", "--time", String(PREDECESSOR_STOP_GRACE_SECONDS), predecessorId]);
    },
    successorPid: () => containerPid(plan.successorContainer),
    fenceOwnerPid,
    sleep: (milliseconds) => Bun.sleep(milliseconds),
    log,
  });
  if (!outcome.handedOver) {
    log(`successor ${outcome.successorContainer} is staged and parked; the predecessor still serves ${stableEndpoint}`);
  }
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (error) {
    console.error(`[runtime-host bootstrap] ${error instanceof Error ? error.message : "bootstrap failed"}`);
    process.exit(1);
  }
}
