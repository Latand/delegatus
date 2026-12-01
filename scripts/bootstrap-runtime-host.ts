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
 *   --stage       build the image and stage the successor; nothing is stopped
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

import { appDirIn } from "../bin/appDir.mjs";
import type { ViewerReleaseIdentity } from "../src/lib/runtime/contracts";
import { ensureCanonicalMirror, resolveCanonicalRevision } from "../src/runtime-host/canonicalMirror";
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
  writeRuntimeHostHandoffIntent,
  writeRuntimeHostRelease,
} from "../src/runtime-host/hostRelease";
import {
  changedEnvironmentKeys,
  environmentMap,
  findRuntimeHostPredecessor,
  runtimeHostImageEnvironment,
  serviceEnvironmentEntries,
  stageRuntimeHostSuccessorContainer,
} from "../src/runtime-host/hostSuccessor";

const USAGE = "usage: bun scripts/bootstrap-runtime-host.ts [origin/main|<40-hex sha>] [--stage|--hand-over]";

const defaultConfigDir = process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || "", ".config");
const stateDir = process.env.LLV_STATE_DIR || path.join(appDirIn(defaultConfigDir), "state");
const deploymentDir = path.join(stateDir, "deployments");
const mirrorDir = path.join(deploymentDir, "canonical.git");
const canonicalRemote = process.env.LLV_VIEWER_CANONICAL_REMOTE || "https://github.com/Latand/delegatus.git";
const runtimeSocket = process.env.LLV_RUNTIME_HOST_SOCKET || path.join(stateDir, "runtime-host.sock");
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

async function command(argv: string[], options: { cwd?: string; timeoutMs?: number; stdin?: Blob } = {}): Promise<string> {
  const command = options.timeoutMs === undefined ? argv : ["/usr/bin/setsid", "--wait", ...argv];
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    stdin: options.stdin,
    stdout: "pipe",
    stderr: "pipe",
    env: withoutUnsupportedApiCredentials(process.env),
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
    const owner = JSON.parse(fs.readFileSync(`${runtimeSocket}.lock`, "utf8")) as { pid?: unknown };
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
  "LLV_RUNTIME_HOST_SOCKET", "LLV_RUNTIME_JOURNAL", "LLV_VIEWER_DEPLOYMENTS",
  "LLV_VIEWER_DEPLOY_ADAPTER", "LLV_VIEWER_DEPLOY_TARGET", "LLV_VIEWER_PORT",
  "LLV_ALLOW_LEGACY_VIEWER",
];

async function bootstrapServiceEnvironment(
  predecessor: string[],
  shell: Readonly<Record<string, string | undefined>>,
): Promise<string[]> {
  const previous = environmentMap(predecessor);
  const configDir = shell.DELEGATUS_CONFIG_DIR || shell.LLV_CONFIG_DIR;
  const selectedFile = shell.DELEGATUS_ENV_FILE || shell.LLV_ENV_FILE || (!configDir && previous.get("LLV_ENV_FILE"));
  const file = path.resolve(selectedFile || path.join(configDir || previous.get("LLV_CONFIG_DIR") || appDirIn(defaultConfigDir), "service.env"));
  // Let Compose interpret quoting, interpolation and optional files exactly as
  // it does for env_file. Request just that file, independent of overrides in
  // the checkout's runtime-host environment map.
  const service = { image: "scratch", env_file: [{ path: file.replaceAll("$", () => "$$"), required: false }] };
  const model = JSON.stringify({ name: "bootstrap", services: { bootstrap: service } });
  let configured: Record<string, string | null>;
  try {
    const raw = await command(["docker", "compose", "-f", "-", "config", "--format", "json"], { stdin: new Blob([model]) });
    configured = JSON.parse(raw).services.bootstrap.environment ?? {};
  } catch {
    // Compose parsing errors can include the offending line and its value.
    throw new Error("could not resolve the runtime-host service env file with Docker Compose");
  }
  const settings = new Map<string, string>();
  for (const key of runtimeSettings) {
    const value = previous.get(key);
    if (value !== undefined) settings.set(key, value);
  }
  for (const [key, value] of Object.entries(configured)) {
    if (value === null) settings.delete(key);
    else settings.set(key, value);
  }
  settings.delete("DELEGATUS_ENV_FILE");
  settings.set("LLV_ENV_FILE", file);
  return serviceEnvironmentEntries(Array.from(settings, ([key, value]) => `${key}=${value}`));
}

export async function prepareRuntimeHostBootstrap(
  target: { mode: RuntimeHostBootstrapMode; revision: string; image: string; stableEndpoint: string },
  ports: Parameters<typeof findRuntimeHostPredecessor>[0],
  shell: Readonly<Record<string, string | undefined>> = process.env,
) {
  const inspected = await findRuntimeHostPredecessor(ports);
  const serviceEnvironment = inspected ? await bootstrapServiceEnvironment(inspected.env, shell) : [];
  const imageDefaults = inspected ? serviceEnvironmentEntries(await runtimeHostImageEnvironment(ports, inspected.imageId)) : [];
  const plan = planRuntimeHostBootstrap({
    ...target,
    predecessor: inspected && { id: inspected.id, name: inspected.name, image: inspected.image },
    changedEnvironmentKeys: inspected ? changedEnvironmentKeys(inspected.env, [...imageDefaults, ...serviceEnvironment]) : [],
  });
  const bootstrapEnvironment = inspected ? { predecessorId: inspected.id, entries: serviceEnvironment } : undefined;
  return { plan, bootstrapEnvironment };
}

async function main(): Promise<number> {
  const { revision: requested, mode } = parseArguments(process.argv.slice(2));
  const revision = await resolveCanonicalRevision(
    requested,
    { mirrorDir, remote: canonicalRemote },
    {
      run: (argv, options) => command(argv, options),
      ensureMirror: () => ensureCanonicalMirror({ deploymentDir, mirrorDir, remote: canonicalRemote }, { run: (argv, options) => command(argv, options) }),
    },
  );
  const image = `${DOCKER_NAMES.imageRepository}:hostboot-${revision}`;
  const { plan, bootstrapEnvironment } = await prepareRuntimeHostBootstrap(
    { mode, revision, image, stableEndpoint }, { docker, fenceOwnerPid },
  );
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
  const currentRelease = readRuntimeHostRelease(runtimeHostReleaseFile());
  log(`the durable runtime-host release record currently names ${currentRelease?.revision ?? "no staged generation"}`);
  await buildRuntimeHostImage(revision, image);
  const candidate: ViewerReleaseIdentity = {
    revision,
    image,
    container: plan.successorContainer,
    endpoint: stableEndpoint,
  };
  const outcome = await executeRuntimeHostBootstrap(plan, candidate, {
    stageSuccessor: (target) => stageRuntimeHostSuccessorContainer(target, runtimeHostImageTag, {
      docker,
      writeRelease: (record) => writeRuntimeHostRelease(record, runtimeHostReleaseFile()),
      readRelease: () => readRuntimeHostRelease(runtimeHostReleaseFile()),
      readHandoffIntent: () => readRuntimeHostHandoffIntent(runtimeHostHandoffIntentFile()),
      writeHandoffIntent: (intent) => writeRuntimeHostHandoffIntent(intent, runtimeHostHandoffIntentFile()),
      clearHandoffIntent: () => clearRuntimeHostHandoffIntent(runtimeHostHandoffIntentFile()),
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
