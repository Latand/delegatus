import { signalFixtureIdentity } from "../src/lib/testing/fixtureProcess";
import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { parseArguments, prepareRuntimeHostBootstrap } from "./bootstrap-runtime-host";
import { executeRuntimeHostBootstrap, renderRuntimeHostBootstrapPlan, type RuntimeHostBootstrapMode } from "../src/runtime-host/hostBootstrap";
import { environmentMap, stageRuntimeHostSuccessorContainer, type RuntimeHostSuccessorPorts } from "../src/runtime-host/hostSuccessor";
import { foldDelegatusEnvironment } from "../bin/envAlias.mjs";
import { appDirIn } from "../bin/appDir.mjs";
import { appConfigDir } from "../src/lib/configDir";
import { activateParkedHost, retireParkedHost } from "../src/runtime-host/parkedActivation";
import {
  readRuntimeHostRelease, runtimeHostReleaseFile, writeRuntimeHostHandoffIntent, writeRuntimeHostRelease,
  type RuntimeHostHandoffIntent, type RuntimeHostReleaseRecord,
} from "../src/runtime-host/hostRelease";

const source = fs.readFileSync(new URL("./bootstrap-runtime-host.ts", import.meta.url), "utf8");
const bootstrap = path.join(import.meta.dir, "bootstrap-runtime-host.ts");

function stopRecordedSleep(pidFile: string): void {
  const file = `${pidFile}.identity`;
  if (fs.existsSync(file)) signalFixtureIdentity(JSON.parse(fs.readFileSync(file, "utf8")), "SIGKILL");
}

test("issue 1216: the bootstrap plans by default and never mutates without an explicit mode", () => {
  expect(parseArguments([])).toEqual({ revision: "origin/main", mode: "plan" });
  expect(parseArguments(["a".repeat(40)])).toEqual({ revision: "a".repeat(40), mode: "plan" });
  expect(parseArguments(["--stage"])).toEqual({ revision: "origin/main", mode: "stage" });
  expect(parseArguments(["a".repeat(40), "--hand-over"])).toEqual({ revision: "a".repeat(40), mode: "hand-over" });
});

test("issue 1216: the bootstrap refuses arguments it does not understand", () => {
  expect(() => parseArguments(["--force"])).toThrow("unsupported option --force");
  expect(() => parseArguments(["main"])).toThrow("invalid revision: use origin/main or a full lowercase commit SHA");
  expect(() => parseArguments(["a".repeat(40), "b".repeat(40)])).toThrow("only one revision may be given");
});

/* The machine this runs on owns live agent sessions, so the statement of what
   will be stopped has to precede every mutation — the image build, the
   staging, and the predecessor stop alike. */
test("issue 1216: the plan is rendered before anything is built, staged, or stopped", () => {
  const planAt = source.indexOf("console.log(renderRuntimeHostBootstrapPlan(plan))");
  const buildAt = source.indexOf("await buildRuntimeHostImage(revision, image)");
  const executeAt = source.indexOf("await executeRuntimeHostBootstrap(plan, candidate,");

  expect(planAt).toBeGreaterThanOrEqual(0);
  expect(buildAt).toBeGreaterThan(planAt);
  expect(executeAt).toBeGreaterThan(buildAt);
});

/* An operator stages now and hands over when they are ready, so the successor
   this script creates has to wait without the #518 deadline — that bound
   exists for a hand-over already in flight, and here there is none until the
   operator starts one. */
test("issue 1216: the bootstrap stages its successor parked rather than on the deployment fence budget", () => {
  expect(source).toContain('fenceWait: "parked"');
  expect(source).not.toContain("LLV_RUNTIME_HOST_FENCE_WAIT_MS");
});

/* The bootstrap replaces the runtime-host generation and nothing else. A
   Viewer container stop or removal here would take down the promoted release
   and the agent sessions inside it. */
test("issue 1216: the bootstrap never stops or removes a Viewer release container", () => {
  expect(source).not.toContain('"container", "rm"');
  expect(source).not.toContain("retireRelease");
  expect(source).not.toContain("switchTarget");
  /* The single stop it performs is the predecessor runtime-host container,
     reached only through the hand-over port. */
  expect(source.match(/"container", "stop"/g)).toHaveLength(1);
});

const fixtureRoots: string[] = [];
afterEach(() => {
  for (const root of fixtureRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function serviceFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-service-"));
  fixtureRoots.push(root);
  const file = path.join(root, "custom.env");
  fs.writeFileSync(file, "");
  const originalEnv = new Map([
    ["LLV_ENV_FILE", file], ["LLV_CONFIG_DIR", root], ["LLV_RUNTIME_EVENTS", "1"],
    ["LLV_STATE_DIR", path.dirname(runtimeHostReleaseFile())],
    ["LLV_VIEWER_CANONICAL_REMOTE", "old-location"], ["REMOVED_SETTING", "yes"],
    ["IMAGE_DEFAULT", "old"], ["LABEL", "cost$5"],
  ]);
  const clientProxies = ["http_proxy=client-proxy", "HTTP_PROXY=client-proxy", "no_proxy=client-bypass", "NO_PROXY=client-bypass"];
  for (const [key, value] of environmentMap(clientProxies)) originalEnv.set(key, value);
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ proxies: { default: { httpProxy: "client-proxy", noProxy: "client-bypass" } } }));
  const target = { revision: "a".repeat(40), image: "fixture:successor", stableEndpoint: "http://127.0.0.1:1" };
  const originalLabels: Record<string, string> = {
    "com.docker.compose.project.working_dir": root, "com.docker.compose.project": "fixture-launch",
  };
  const sharedDirs = [root, path.dirname(runtimeHostReleaseFile())];
  const mounts = sharedDirs.map(dir => ({ Type: "bind", Source: dir, Destination: dir, RW: true }));
  const binds = sharedDirs.map(dir => `${dir}:${dir}:rw`);
  let dockerEnvironment: Record<string, string> = {};
  let intent: RuntimeHostHandoffIntent | null = null;
  let release: RuntimeHostReleaseRecord | null = null;
  let generation = 0;
  let ownerPid = 42;
  let created: string[] = [];
  const activationFile = () => path.join(root, `activation-${generation}`);
  const state = {
    onIntent: undefined as ((intent: RuntimeHostHandoffIntent) => void) | undefined,
    beforeRetire: () => {}, beforeRemove: () => {}, stopped: false,
    successorMounts: mounts,
    imageExists: true, failRun: false, loseFenceOnRearm: false,
    extraEnv: [] as string[], labels: {} as Record<string, string>,
  };
  const defaults = ["IMAGE_DEFAULT=new"];
  const calls: string[][] = [];
  const values = (flag: string) => created.filter((_, i) => created[i - 1] === flag);
  const ports: RuntimeHostSuccessorPorts = {
    docker: async (args) => {
      calls.push(args);
      if (args[0] === "context" && args[1] === "inspect") {
        const result = Bun.spawnSync(["docker", ...args], {
          env: { PATH: process.env.PATH, HOME: root, ...dockerEnvironment }, stdout: "pipe", stderr: "pipe",
        });
        expect(result.exitCode).toBe(0);
        return result.stdout.toString().trim();
      }
      if (args[0] === "image" && args.at(-1) === target.image) {
        if (!state.imageExists) throw new Error("No such image");
        return args.includes("--format") ? JSON.stringify(defaults) : "[]";
      }
      if (state.loseFenceOnRearm && args[1] === "update" && args.includes("unless-stopped")) ownerPid = 43;
      if (args[0] === "tag" || args[1] === "update" || args[1] === "start") return "";
      if (args[1] === "ls") return "original-id";
      if (args[1] === "inspect" && args[2] === "original-id") {
        return JSON.stringify([{
          Name: "/fixture-predecessor", State: { Pid: 42 }, Mounts: mounts, HostConfig: { Binds: binds },
          Config: { Image: "fixture:original", Cmd: ["serve"], Labels: originalLabels,
            Env: Array.from(originalEnv, ([key, value]) => `${key}=${value}`) },
        }]);
      }
      if (args[0] === "run") {
        if (state.failRun) throw new Error("fixture create interrupted");
        if (created.length) throw new Error("Conflict");
        generation++;
        state.stopped = false;
        created = args;
        fs.writeFileSync(activationFile(), "");
        return `successor-${generation}`;
      }
      if (args[0] === "exec" && args[1] === `successor-${generation}`) {
        if (args[2] === "sh") return fs.statSync(activationFile()).size ? "retired" : "available";
        if (args[2] !== "bun-container" || args[3] !== "/app/src/runtime-host/parkedActivation.ts") throw new Error("unexpected fixture exec");
        state.beforeRetire();
        retireParkedHost(activationFile());
        return "";
      }
      if (args[1] === "rm" && args.at(-1) === `successor-${generation}`) {
        state.beforeRemove();
        if (!args.includes("-f") && !state.stopped) throw new Error("container is running");
        created = [];
        return "";
      }
      if (args[1] === "inspect") {
        if (!created.length || args[2] !== values("--name")[0]) throw new Error("No such container");
        const env = environmentMap([...defaults, ...clientProxies, ...values("-e"), ...state.extraEnv]);
        return JSON.stringify([{
          Id: `successor-${generation}`, Mounts: state.successorMounts, State: { Running: !state.stopped, Status: state.stopped ? "exited" : "running" },
          Config: {
            Image: target.image, Env: Array.from(env, ([key, value]) => `${key}=${value}`),
            Labels: { ...Object.fromEntries(environmentMap(values("--label"))), ...state.labels },
          },
        }]);
      }
      throw new Error("unexpected fixture Docker operation");
    },
    fenceOwnerPid: () => ownerPid,
    readHandoffIntent: () => intent, writeHandoffIntent: value => { state.onIntent?.(value); intent = value; },
    clearHandoffIntent: () => { intent = null; },
    readRelease: () => release, writeRelease: value => { release = value; },
    now: () => "2026-01-01T00:00:00.000Z", wait: async () => {},
  };
  const prepare = (mode: RuntimeHostBootstrapMode = "stage", shell = {}) => {
    dockerEnvironment = { DOCKER_CONFIG: root, ...shell };
    return prepareRuntimeHostBootstrap({ ...target, mode }, ports, dockerEnvironment);
  };
  async function execute(prepared: Awaited<ReturnType<typeof prepare>>) {
    const { plan, bootstrapEnvironment } = prepared;
    const candidate = { ...target, container: plan.successorContainer, endpoint: target.stableEndpoint };
    return executeRuntimeHostBootstrap(plan, candidate, {
      stageSuccessor: identity => stageRuntimeHostSuccessorContainer(identity, "fixture:runtime", ports, {
        fenceWait: "parked", bootstrapEnvironment,
      }),
      stopPredecessor: async id => { expect(id).toBe("original-id"); ownerPid = 43; },
      successorPid: async () => 43, fenceOwnerPid: ports.fenceOwnerPid, log: () => {}, sleep: async () => {},
    });
  }
  return { root, file, mounts, activationFile, originalEnv, originalLabels, defaults, state, calls, prepare, execute, values,
    owner: ports.fenceOwnerPid, setRelease: ports.writeRelease,
    setOwner: (pid: number) => { ownerPid = pid; } };
}

test("plan and docker run use the candidate defaults and the exact current file values", async () => {
  const fixture = serviceFixture();
  const remote = "LLV_VIEWER_CANONICAL_REMOTE";
  const pluginKey = ["FIXTURE", "API", "KEY"].join("_");
  fs.writeFileSync(fixture.file, [
    `${remote}="new=location"`, "LABEL='cost$5'", "DOUBLE='cost$$5'", "EMPTY_SETTING=",
    "LLV_AGENT_REGISTRY_SQLITE=read", `${pluginKey}=fixture`, "DELEGATUS_RUNTIME_HOST_REVISION=obsolete",
  ].join("\n"));
  fixture.state.imageExists = false;
  expect(renderRuntimeHostBootstrapPlan((await fixture.prepare()).plan)).toContain("pending candidate image build");
  fixture.state.imageExists = true;
  const prepared = await fixture.prepare();
  expect(prepared.plan.changedEnvironmentKeys).toEqual([
    "DOUBLE", "EMPTY_SETTING", "IMAGE_DEFAULT", "LLV_AGENT_REGISTRY_SQLITE",
    "LLV_RUNTIME_HOST_HANDOFF_INTENT_TARGET", "LLV_RUNTIME_HOST_RELEASE_TARGET", "LLV_RUNTIME_HOST_ROLLBACK_INTENT_TARGET",
    "LLV_RUNTIME_HOST_ROLLBACK_TARGET", "LLV_RUNTIME_HOST_SOCKET", "LLV_STATE_DIR", remote, "REMOVED_SETTING",
  ]);
  const rendered = renderRuntimeHostBootstrapPlan(prepared.plan);
  expect(rendered).toContain(prepared.plan.changedEnvironmentKeys.join(", "));
  expect(rendered).not.toContain("new=location");
  await fixture.execute(prepared);
  const entries = fixture.values("-e");
  for (const expected of [`${remote}=new=location`, "LABEL=cost$5", "DOUBLE=cost$$5", "EMPTY_SETTING=",
    "LLV_AGENT_REGISTRY_SQLITE=read", "LLV_RUNTIME_EVENTS=1", `LLV_RUNTIME_HOST_REVISION=${prepared.plan.revision}`]) {
    expect(entries).toContain(expected);
  }
  for (const key of [pluginKey, "DELEGATUS_RUNTIME_HOST_REVISION", "REMOVED_SETTING", "IMAGE_DEFAULT"]) {
    expect(environmentMap(entries).has(key)).toBe(false);
  }
}, 30_000);

test("recorded env file resolves against the Compose install even with an exported config directory", async () => {
  const fixture = serviceFixture();
  fixture.originalEnv.set("LLV_ENV_FILE", "custom.env");
  fs.writeFileSync(fixture.file, "SETTING=recorded");
  fs.writeFileSync(path.join(fixture.root, "service.env"), "SETTING=other");
  const entries = async (shell: Record<string, string>) => environmentMap((await fixture.prepare("stage", shell)).bootstrapEnvironment!.entries);
  const installed = await entries({ DELEGATUS_CONFIG_DIR: fixture.root });
  expect(installed.get("SETTING")).toBe("recorded");
  expect(installed.get("LLV_ENV_FILE")).toBe(fixture.file);
  const override = path.relative(process.cwd(), path.join(fixture.root, "service.env"));
  expect((await entries({ LLV_ENV_FILE: override })).get("SETTING")).toBe("other");
  fs.unlinkSync(fixture.file);
  await expect(entries({})).rejects.toThrow("could not resolve");
  delete fixture.originalLabels["com.docker.compose.project.working_dir"];
  await expect(entries({})).rejects.toThrow("no recorded Compose project directory");
  fs.writeFileSync(path.join(fixture.root, "service.env"), 'BROKEN="private-fixture\n');
  await expect(entries({ DELEGATUS_ENV_FILE: override })).rejects.toThrow("could not resolve");
}, 30_000);

test("socket and fence changes under either prefix refuse before a Docker mutation", async () => {
  const fixture = serviceFixture();
  for (const key of ["LLV_RUNTIME_HOST_SOCKET", "DELEGATUS_RUNTIME_HOST_SOCKET", "LLV_RUNTIME_HOST_FENCE", "DELEGATUS_RUNTIME_HOST_FENCE"]) {
    fs.writeFileSync(fixture.file, `${key}=${path.join(fixture.root, "different")}`);
    for (const mode of ["stage", "hand-over"] as const) {
      await expect(fixture.prepare(mode)).rejects.toThrow("socket or fence differs");
    }
  }
  fs.writeFileSync(fixture.file, "");
  fixture.defaults.push("DELEGATUS_RUNTIME_HOST_FENCE=/fixture/different.lock");
  await expect(fixture.prepare()).rejects.toThrow("socket or fence differs");
  expect(fixture.calls.every(args => args[1] === "ls" || args[1] === "inspect")).toBe(true);
}, 30_000);

function compose(root: string, environment: Record<string, string>) {
  const result = Bun.spawnSync(["docker", "compose", "--profile", "*", "config", "--format", "json"], {
    cwd: path.join(import.meta.dir, ".."), env: { PATH: process.env.PATH, HOME: root, ...environment },
    stdout: "pipe", stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout.toString());
}

test("nested Viewer Compose retains the original shell opt-outs and transcription backend after hand-over", async () => {
  const fixture = serviceFixture();
  const original = compose(fixture.root, { DO_NOT_TRACK: "1", LLV_TELEMETRY: "0", LLV_TRANSCRIBE_BACKEND: "local", LLV_ENV_FILE: fixture.file });
  for (const key of ["DO_NOT_TRACK_OVERRIDE", "DELEGATUS_TELEMETRY_OVERRIDE", "LLV_TRANSCRIBE_BACKEND"]) {
    fixture.originalEnv.set(key, original.services["runtime-host"].environment[key]);
  }
  fixture.originalEnv.set("DO_NOT_TRACK", "obsolete");
  expect((await fixture.execute(await fixture.prepare("hand-over"))).handedOver).toBe(true);
  const successor = Object.fromEntries(environmentMap(fixture.values("-e")));
  foldDelegatusEnvironment(successor);
  expect(successor.DO_NOT_TRACK).toBeUndefined();
  expect(compose(fixture.root, successor).services.viewer.environment).toMatchObject({
    DO_NOT_TRACK_OVERRIDE: "1", DELEGATUS_TELEMETRY_OVERRIDE: "0", LLV_TRANSCRIBE_BACKEND: "local",
  });
}, 30_000);

test("the Compose launch retains deployments while an edited canonical remote reaches hand-over", async () => {
  const fixture = serviceFixture();
  fs.writeFileSync(fixture.file, "LLV_VIEWER_DEPLOYMENTS=0\nLLV_VIEWER_CANONICAL_REMOTE=original");
  const launch = compose(fixture.root, { LLV_ENV_FILE: fixture.file, LLV_VIEWER_DEPLOYMENTS: "1" });
  const env = launch.services["runtime-host"].environment;
  expect(env.LLV_VIEWER_DEPLOYMENTS).toBe("1");
  fixture.originalEnv.set("LLV_VIEWER_DEPLOYMENTS", env.LLV_VIEWER_DEPLOYMENTS);
  fixture.originalEnv.set("LLV_VIEWER_CANONICAL_REMOTE", env.LLV_VIEWER_CANONICAL_REMOTE);
  fs.writeFileSync(fixture.file, "LLV_VIEWER_DEPLOYMENTS=0\nDELEGATUS_VIEWER_DEPLOYMENTS=0\nLLV_VIEWER_CANONICAL_REMOTE=updated");
  const prepared = await fixture.prepare("hand-over");
  expect(prepared.plan.changedEnvironmentKeys).not.toContain("LLV_VIEWER_DEPLOYMENTS");
  expect(prepared.plan.changedEnvironmentKeys).toContain("LLV_VIEWER_CANONICAL_REMOTE");
  await fixture.execute(prepared);
  const successor = Object.fromEntries(environmentMap(fixture.values("-e")));
  foldDelegatusEnvironment(successor);
  expect(successor).toMatchObject({ LLV_VIEWER_DEPLOYMENTS: "1", LLV_VIEWER_CANONICAL_REMOTE: "updated" });
}, 30_000);

test("staging refuses before mutation when only the predecessor state directory holds its release", async () => {
  const fixture = serviceFixture();
  const shared = await fixture.prepare();
  const socket = environmentMap(shared.bootstrapEnvironment!.entries).get("LLV_RUNTIME_HOST_SOCKET")!;
  fixture.originalEnv.set("LLV_RUNTIME_HOST_SOCKET", socket);
  fixture.calls.length = 0;

  const installed = path.join(fixture.root, "state-a");
  const bootstrapState = path.join(fixture.root, "state-b");
  const previous = {
    image: "fixture:original", revision: "b".repeat(40), container: "fixture-predecessor",
    endpoint: "http://127.0.0.1:1", stagedAt: "2026-01-01T00:00:00.000Z",
  };
  fixture.originalEnv.set("LLV_RUNTIME_HOST_IMAGE", previous.image);
  fixture.originalEnv.set("LLV_RUNTIME_HOST_REVISION", previous.revision);
  fixture.originalEnv.set("LLV_RUNTIME_HOST_CONTAINER", previous.container);
  fixture.originalEnv.set("LLV_STATE_DIR", installed);
  const saved = process.env.LLV_STATE_DIR;
  try {
    process.env.LLV_STATE_DIR = installed;
    const releaseFile = runtimeHostReleaseFile();
    expect(releaseFile).toBe(path.join(installed, "runtime-host-release.json"));
    writeRuntimeHostRelease(previous);
    fs.mkdirSync(bootstrapState);
    process.env.LLV_STATE_DIR = bootstrapState;
    expect(readRuntimeHostRelease()).toBeNull();
    await expect(fixture.prepare("stage").then(fixture.execute))
      .rejects.toThrow("record location differs from bootstrap for LLV_RUNTIME_HOST_RELEASE_TARGET");
    expect(fixture.calls.every(args => args[1] === "ls" || args[1] === "inspect")).toBe(true);
    expect(fixture.owner()).toBe(42);
    expect(readRuntimeHostRelease(releaseFile)).toEqual(previous);
    expect(fs.readdirSync(bootstrapState)).toEqual([]);
  } finally {
    if (saved === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = saved;
  }
}, 30_000);

test.each(["agent-log-viewer", "delegatus"])("bootstrap protects the predecessor that cached %s before a second install appeared", cachedName => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-two-installs-")));
  fixtureRoots.push(root);
  const legacy = path.join(root, "agent-log-viewer");
  const preferred = path.join(root, "delegatus");
  const cached = path.join(root, cachedName);
  const installed = cached === legacy ? legacy : path.join(root, "original-install");
  const second = cached === legacy ? preferred : legacy;
  const socket = path.join(installed, "state", "runtime-host.sock");
  const candidate = "a".repeat(40);
  const previous = {
    image: "fixture:original", revision: "b".repeat(40), container: "fixture-predecessor",
    endpoint: "http://127.0.0.1:1", stagedAt: "2026-01-01T00:00:00.000Z",
  };
  fs.mkdirSync(installed);
  if (cached === preferred) fs.symlinkSync(installed, preferred, "dir");
  const savedConfig = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = root;
    expect(appConfigDir()).toBe(cached);
    const release = path.join(appConfigDir(), "state", "runtime-host-release.json");
    writeRuntimeHostRelease(previous, release);
    fs.writeFileSync(`${socket}.lock`, JSON.stringify({ pid: 42 }));
    fs.writeFileSync(path.join(root, "inspect.json"), JSON.stringify([{
      Name: `/${previous.container}`, State: { Pid: 42 },
      Mounts: [{ Type: "bind", Source: root, Destination: root, RW: true }],
      HostConfig: { Binds: [`${root}:${root}:rw`] },
      Config: { Cmd: ["serve"], Image: previous.image, Env: [
        `XDG_CONFIG_HOME=${root}`, `LLV_RUNTIME_HOST_SOCKET=${socket}`, `LLV_RUNTIME_HOST_IMAGE=${previous.image}`,
        `LLV_RUNTIME_HOST_REVISION=${previous.revision}`, `LLV_RUNTIME_HOST_CONTAINER=${previous.container}`,
      ] },
    }]));
    fs.writeFileSync(path.join(root, "git"), `#!/bin/sh
case "$*" in
  *--is-bare-repository) echo true ;;
  *--disambiguate=${candidate}|*--verify*) echo ${candidate} ;;
  *"cat-file -t "*) echo commit ;;
  *) echo "$*" >> "$HOME/mutations"; exit 1 ;;
esac
`, { mode: 0o700 });
    fs.writeFileSync(path.join(root, "docker"), `#!/bin/sh
case "$1 $2" in
  "container ls") echo original-id ;;
  "container inspect") cat "$HOME/inspect.json" ;;
  "image inspect") echo "No such image" >&2; exit 1 ;;
  "compose "*) cat >/dev/null; echo '{"services":{"bootstrap":{}}}' ;;
  *) echo "$*" >> "$HOME/mutations"; exit 1 ;;
esac
`, { mode: 0o700 });
    const run = (...args: string[]) => {
      const env: Record<string, string> = {
        HOME: root, XDG_CONFIG_HOME: root, TMPDIR: root, PATH: `${root}:${process.env.PATH}`, LLV_RUNTIME_HOST_SOCKET: socket,
      };
      return spawnSync(process.execPath, [bootstrap, candidate, ...args], {
        env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 10_000,
      });
    };
    if (cached === legacy) fs.symlinkSync(legacy, preferred, "dir");
    const plan = run();
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout).toContain(`${previous.container} (original-id)`);
    if (cached === legacy) fs.unlinkSync(preferred);
    const bootstrapState = path.join(second, "state");
    fs.mkdirSync(path.join(bootstrapState, "deployments"), { recursive: true });
    expect(appConfigDir()).toBe(cached);
    expect(appDirIn(root)).toBe(second);
    for (const mode of ["--stage", "--hand-over"]) {
      const refused = run(mode);
      expect(refused.status, refused.stderr).toBe(1);
      expect(refused.stderr).toContain("runtime-host predecessor default state directory is ambiguous");
    }
    expect(fs.existsSync(path.join(root, "mutations"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(`${socket}.lock`, "utf8"))).toEqual({ pid: 42 });
    expect(readRuntimeHostRelease(path.join(bootstrapState, "runtime-host-release.json"))).toBeNull();
    expect(readRuntimeHostRelease(path.join(installed, "state", "runtime-host-release.json"))).toEqual(previous);
  } finally {
    if (savedConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedConfig;
  }
}, 30_000);

test("handoff intent paths agree with the writer after a state directory change", async () => {
  const fixture = serviceFixture();
  fixture.originalEnv.set("LLV_VIEWER_DEPLOYMENTS", "1");
  for (const key of ["LLV_RUNTIME_HOST_HANDOFF_INTENT_TARGET", "DELEGATUS_RUNTIME_HOST_HANDOFF_INTENT_TARGET"]) {
    fs.writeFileSync(fixture.file, `${key}=${path.join(fixture.root, "other-intent")}`);
    await expect(fixture.prepare("hand-over")).rejects.toThrow("record location differs");
  }
  expect(fixture.calls.every(args => args[1] === "ls" || args[1] === "inspect")).toBe(true);
  const state = path.join(fixture.root, "other-state");
  fs.writeFileSync(fixture.file, `DELEGATUS_STATE_DIR=${state}`);
  const key = "LLV_RUNTIME_HOST_HANDOFF_INTENT_TARGET";
  const previous = process.env[key];
  try {
    const writer = path.join(fixture.root, "handoff.json");
    process.env[key] = writer;
    fixture.originalEnv.set(key, writer);
    const prepared = await fixture.prepare("hand-over");
    fixture.state.onIntent = intent => writeRuntimeHostHandoffIntent(intent, prepared.records.handoff);
    fixture.setRelease({ image: "fixture:original", revision: "original", container: "original-id",
      endpoint: "http://127.0.0.1:1", stagedAt: "2026-01-01T00:00:00.000Z" });
    await fixture.execute(prepared);
    const successor = Object.fromEntries(environmentMap(fixture.values("-e")));
    foldDelegatusEnvironment(successor);
    expect(successor.LLV_STATE_DIR).toBe(state);
    expect(successor[key]).toBe(writer);
    // Resolve the reader's paths under its own root. Only the directory
    // passed to docker run exposes the host writer's file to this reader.
    const readerRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-reader-"));
    fixtureRoots.push(readerRoot);
    const readIntent = () => {
      const reader = Bun.spawnSync([process.execPath, "-e",
        'import { readRuntimeHostHandoffIntent } from "./src/runtime-host/hostRelease"; console.log(JSON.stringify(readRuntimeHostHandoffIntent()))'], {
        cwd: path.join(import.meta.dir, ".."), env: {
          ...successor, HOME: readerRoot, XDG_CONFIG_HOME: readerRoot, TMPDIR: readerRoot,
          [key]: path.join(readerRoot, successor[key]),
        }, stdout: "pipe", stderr: "pipe",
      });
      expect(reader.exitCode).toBe(0);
      return JSON.parse(reader.stdout.toString());
    };
    expect(readIntent()).toBeNull();
    const bind = fixture.values("-v").find(value => value.split(":")[1] === fixture.root);
    expect(bind).toBe(`${fixture.root}:${fixture.root}:rw`);
    const [source, destination] = bind!.split(":");
    const mounted = path.join(readerRoot, destination);
    fs.mkdirSync(path.dirname(mounted), { recursive: true });
    fs.symlinkSync(source, mounted, "dir");
    expect(readIntent()).toMatchObject({
      predecessorId: "original-id", previousRelease: { image: "fixture:original" }, successorRelease: { image: "fixture:successor" },
    });
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}, 30_000);

test("equal record paths require a shared writable parent that the successor will mount", async () => {
  const fixture = serviceFixture();
  const key = "LLV_RUNTIME_HOST_HANDOFF_INTENT_TARGET";
  const saved = process.env[key];
  const privateDir = path.join(fixture.root, "private");
  const file = path.join(privateDir, "handoff.json");
  const privateMount = { Type: "tmpfs", Source: "", Destination: privateDir, RW: true };
  try {
    process.env[key] = file;
    fixture.originalEnv.set(key, file);
    fs.writeFileSync(fixture.file, `${key}=${file}`);
    // The top-level bind is shared, but a nested mount hides its contents.
    fixture.mounts.push(privateMount);
    await expect(fixture.prepare()).rejects.toThrow("shared writable directory bind");
    Object.assign(privateMount, { Type: "bind", Source: privateDir, RW: false });
    await expect(fixture.prepare()).rejects.toThrow("shared writable directory bind");
    Object.assign(privateMount, { Source: fixture.root, RW: true });
    await expect(fixture.prepare()).rejects.toThrow("shared writable directory bind");
    privateMount.Source = privateDir;
    await expect(fixture.prepare()).rejects.toThrow("bind is not copied");

    fixture.mounts.pop();
    const rootMount = fixture.mounts.shift()!;
    await expect(fixture.prepare()).rejects.toThrow("shared writable directory bind");
    expect(fixture.calls.every(args => args[1] === "ls" || args[1] === "inspect")).toBe(true);
    fixture.mounts.unshift(rootMount);
    const prepared = await fixture.prepare("hand-over");
    // Inspect the parked reader too. The candidate image can add a volume.
    fixture.state.successorMounts = [...fixture.mounts, { ...privateMount, Type: "volume" }];
    let published = false;
    fixture.state.onIntent = () => { published = true; };
    await expect(fixture.execute(prepared)).rejects.toThrow("shared writable directory bind");
    expect(published).toBe(false);
    expect(fixture.owner()).toBe(42);
  } finally {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  }
}, 30_000);

test("Compose project interpolation survives the original launch and a successor generation", async () => {
  for (const project of [undefined, "fixture-project"]) {
    const fixture = serviceFixture();
    fs.writeFileSync(fixture.file, "INSTANCE=${COMPOSE_PROJECT_NAME}");
    const environment: Record<string, string> = { LLV_ENV_FILE: fixture.file };
    if (project) environment.COMPOSE_PROJECT_NAME = project;
    const model = compose(fixture.root, environment);
    fixture.originalLabels["com.docker.compose.project"] = model.name;
    const original = model.services["runtime-host"].environment.INSTANCE;
    expect(original).toBe(project ?? "agent-log-viewer");
    fixture.originalEnv.set("INSTANCE", original);
    const prepared = await fixture.prepare();
    expect(prepared.plan.changedEnvironmentKeys).not.toContain("INSTANCE");
    await fixture.execute(prepared);
    expect(fixture.values("-e")).toContain(`INSTANCE=${original}`);
    delete fixture.originalLabels["com.docker.compose.project"];
    Object.assign(fixture.originalLabels, Object.fromEntries(environmentMap(fixture.values("--label"))));
    const next = await fixture.prepare("plan", { COMPOSE_PROJECT_NAME: "unrelated" });
    expect(next.bootstrapEnvironment!.entries).toContain(`INSTANCE=${original}`);
  }
}, 30_000);

test("the first upgrade of a legacy successor requires the launch project when the service file uses it", async () => {
  const fixture = serviceFixture();
  for (const key of Object.keys(fixture.originalLabels)) delete fixture.originalLabels[key];
  Object.assign(fixture.originalLabels, {
    "dev.live-log-viewer.runtime-host-successor": "1", "dev.live-log-viewer.runtime-host-predecessor": "launch-id",
  });
  fs.writeFileSync(fixture.file, "LITERAL='project name'");
  const literal = await fixture.prepare();
  expect(literal.bootstrapEnvironment!.entries).toContain("LITERAL=project name");
  expect(literal.bootstrapEnvironment!.composeProjectName).toBeUndefined();

  const project = "previous-install";
  fs.writeFileSync(fixture.file, "INSTANCE=${COMPOSE_PROJECT_NAME}");
  const launch = compose(fixture.root, { LLV_ENV_FILE: fixture.file, COMPOSE_PROJECT_NAME: project });
  fixture.originalEnv.set("INSTANCE", launch.services["runtime-host"].environment.INSTANCE);
  await expect(fixture.prepare()).rejects.toThrow("set COMPOSE_PROJECT_NAME to the original launch project");
  expect(fixture.calls.some(args => args[0] === "run")).toBe(false);
  const prepared = await fixture.prepare("stage", { COMPOSE_PROJECT_NAME: project });
  expect(prepared.plan.changedEnvironmentKeys).not.toContain("INSTANCE");
  await fixture.execute(prepared);
  expect(fixture.values("-e")).toContain(`INSTANCE=${project}`);
  expect(fixture.values("--label")).toContain(`dev.live-log-viewer.compose-project=${project}`);
}, 30_000);

test("an absolute service file survives removal of the original launch checkout", async () => {
  const fixture = serviceFixture();
  const checkout = fs.mkdtempSync(path.join(fixture.root, "launch-"));
  fixture.originalLabels["com.docker.compose.project.working_dir"] = checkout;
  fs.rmdirSync(checkout);
  fs.writeFileSync(fixture.file, "SETTING=available");
  await fixture.execute(await fixture.prepare());
  expect(fixture.values("-e")).toContain("SETTING=available");
  fixture.originalEnv.set("LLV_ENV_FILE", "custom.env");
  await expect(fixture.prepare()).rejects.toThrow("could not resolve");
}, 30_000);

test("printed changes use client proxies and expose service proxy edits and removals", async () => {
  const fixture = serviceFixture();
  const shell = { DOCKER_CONFIG: fixture.root, DOCKER_HOST: "unix:///fixture/socket" };
  fs.writeFileSync(path.join(fixture.root, "config.json"), JSON.stringify({ proxies: {
    default: { httpProxy: "other" }, [shell.DOCKER_HOST]: { httpProxy: "client" },
  } }));
  fixture.originalEnv.set("http_proxy", "client");
  fixture.originalEnv.set("HTTP_PROXY", "client");
  const plan = async () => renderRuntimeHostBootstrapPlan((await fixture.prepare("plan", shell)).plan);
  expect(await plan()).not.toMatch(/http_proxy/i);
  fs.writeFileSync(fixture.file, "HTTP_PROXY=edited");
  expect(await plan()).toContain("HTTP_PROXY");
  fixture.originalEnv.set("HTTP_PROXY", "edited");
  expect(await plan()).not.toMatch(/http_proxy/i);
  fs.writeFileSync(fixture.file, "");
  expect(await plan()).toContain("HTTP_PROXY");
  expect(await plan()).not.toContain("http_proxy");
}, 30_000);

test("Docker resolves a shorthand daemon host for the proxy plan and parked hand-over", async () => {
  const fixture = serviceFixture();
  const shell = { DOCKER_HOST: "unix://" };
  fs.writeFileSync(path.join(fixture.root, "config.json"), JSON.stringify({ proxies: {
    "unix:///var/run/docker.sock": { httpProxy: "client-proxy", noProxy: "client-bypass" },
  } }));
  const settings = (await fixture.prepare("plan", shell)).bootstrapEnvironment!.entries;
  const priorProxies = [...fixture.originalEnv].filter(([key]) => /_proxy$/i.test(key));
  fixture.originalEnv.clear();
  for (const [key, value] of [...environmentMap([...fixture.defaults, ...settings]), ...priorProxies]) {
    fixture.originalEnv.set(key, value);
  }
  const stage = await fixture.prepare("stage", shell);
  expect(stage.plan.changedEnvironmentKeys).toEqual([]);
  await fixture.execute(stage);
  expect(fixture.values("-e").some(entry => /_proxy=/i.test(entry))).toBe(false);
  const resume = await fixture.prepare("hand-over", shell);
  expect(resume.plan.changedEnvironmentKeys).toEqual([]);
  expect((await fixture.execute(resume)).handedOver).toBe(true);
  expect(fixture.calls.filter(args => args[0] === "run")).toHaveLength(1);
}, 30_000);

test("restaging at the removal boundary keeps a successor that has acquired the fence running", async () => {
  const fixture = serviceFixture();
  await fixture.execute(await fixture.prepare());
  fs.writeFileSync(fixture.file, "SETTING=edited");
  const corrected = await fixture.prepare();
  let release: (() => void) | undefined;
  fixture.state.beforeRetire = () => {
    release = activateParkedHost(fixture.activationFile(), () => fixture.setOwner(43));
  };
  try {
    await expect(fixture.execute(corrected)).rejects.toThrow("activation is in progress or serving");
    expect(fixture.calls.some(args => args[1] === "rm")).toBe(false);
    expect(fixture.values("--name")).toEqual([corrected.plan.successorContainer]);
    expect(fixture.owner()).toBe(43);
  } finally {
    release?.();
  }
}, 30_000);

test("a stopped successor that starts during non-forced removal survives", async () => {
  const fixture = serviceFixture();
  await fixture.execute(await fixture.prepare());
  fs.writeFileSync(fixture.file, "SETTING=edited");
  fixture.state.stopped = true;
  fixture.state.beforeRemove = () => { fixture.state.stopped = false; fixture.setOwner(43); };
  await expect(fixture.execute(await fixture.prepare())).rejects.toThrow("container is running");
  expect(fixture.calls.filter(args => args[1] === "rm")).toEqual([["container", "rm", "successor-1"]]);
  expect(fixture.owner()).toBe(43);
}, 30_000);

test("an interrupted removal remains retired across restart and can be restaged after reverting the edit", async () => {
  const fixture = serviceFixture();
  await fixture.execute(await fixture.prepare());
  fs.writeFileSync(fixture.file, "SETTING=edited");
  fixture.state.beforeRemove = () => { throw new Error("removal interrupted"); };
  await expect(fixture.execute(await fixture.prepare())).rejects.toThrow("removal interrupted");
  const restarted = Bun.spawnSync([process.execPath, "-e",
    'import { activateParkedHost } from "./src/runtime-host/parkedActivation"; activateParkedHost(process.argv[1], () => {});',
    fixture.activationFile()], { cwd: path.join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  expect(restarted.exitCode).toBe(1);
  expect(restarted.stderr.toString()).toContain("has been retired");
  fs.writeFileSync(fixture.file, "");
  await expect(fixture.execute(await fixture.prepare("hand-over"))).rejects.toThrow("was retired");
  fixture.state.beforeRemove = () => {};
  await fixture.execute(await fixture.prepare());
  expect((await fixture.execute(await fixture.prepare("hand-over"))).handedOver).toBe(true);
}, 30_000);

test("client proxy injection permits resume and an explicit proxy edit permits same-revision restaging", async () => {
  const fixture = serviceFixture();
  fs.writeFileSync(fixture.file, "HTTP_PROXY=first");
  await fixture.execute(await fixture.prepare());
  await fixture.execute(await fixture.prepare());
  expect(fixture.calls.filter(args => args[0] === "run")).toHaveLength(1);
  for (const key of [["FIXTURE", "API", "KEY"].join("_"), "DELEGATUS_RUNTIME_HOST_REVISION"]) {
    fixture.state.extraEnv = [`${key}=unplanned`];
    await expect(fixture.execute(await fixture.prepare("hand-over"))).rejects.toThrow(`keys: ${key}`);
  }
  fixture.state.extraEnv = [];
  fs.writeFileSync(fixture.file, "HTTP_PROXY=second");
  await expect(fixture.execute(await fixture.prepare("hand-over"))).rejects.toThrow("keys: HTTP_PROXY");
  const corrected = await fixture.prepare();
  fixture.state.labels["dev.live-log-viewer.runtime-host-predecessor"] = "foreign";
  await expect(fixture.execute(corrected)).rejects.toThrow("planned parked generation");
  delete fixture.state.labels["dev.live-log-viewer.runtime-host-predecessor"];
  fixture.setOwner(43);
  await expect(fixture.execute(corrected)).rejects.toThrow("serving predecessor changed");
  expect(fixture.calls.some(args => args[1] === "rm")).toBe(false);
  fixture.setOwner(42);
  fixture.state.loseFenceOnRearm = true;
  await expect(fixture.execute(corrected)).rejects.toThrow("lost the fence");
  expect(fixture.calls.some(args => args[1] === "rm")).toBe(false);
  fixture.state.loseFenceOnRearm = false;
  fixture.setOwner(42);
  fixture.state.beforeRemove = () => {
    expect(() => activateParkedHost(fixture.activationFile(), () => fixture.setOwner(43))).toThrow("has been retired");
  };
  await fixture.execute(corrected);
  expect(fixture.calls.filter(args => args[1] === "rm")).toEqual([["container", "rm", "-f", "successor-1"]]);
  expect(fixture.values("-e")).toContain("HTTP_PROXY=second");
  fs.writeFileSync(fixture.file, "");
  await expect(fixture.execute(await fixture.prepare("hand-over"))).rejects.toThrow("keys: HTTP_PROXY");
  fixture.state.failRun = true;
  await expect(fixture.execute(await fixture.prepare())).rejects.toThrow("fixture create interrupted");
  fixture.state.failRun = false;
  await fixture.execute(await fixture.prepare());
  expect(environmentMap(fixture.values("-e")).has("HTTP_PROXY")).toBe(false);
  expect((await fixture.execute(await fixture.prepare("hand-over"))).handedOver).toBe(true);
}, 30_000);

test("the bootstrap retries a fetch after timing out a command with a hanging child", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-bootstrap-mirror-timeout-"));
  const state = path.join(sandbox, "state");
  const bin = path.join(sandbox, "bin");
  const sourceRepo = path.join(sandbox, "source");
  const remote = path.join(sandbox, "canonical.git");
  const mirror = path.join(state, "deployments", "canonical.git");
  const shim = path.join(bin, "git");
  const attempts = path.join(sandbox, "fetch-attempts");
  const childPidFile = path.join(sandbox, "fetch-child.pid");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(sourceRepo);
  fs.mkdirSync(remote);
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("/usr/bin/git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr || `git ${args[0]} failed`);
    return result.stdout.trim();
  };
  const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  try {
    git(remote, "init", "--bare", "--initial-branch=main");
    git(sourceRepo, "init", "--initial-branch=main");
    git(sourceRepo, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "release");
    const revision = git(sourceRepo, "rev-parse", "HEAD");
    git(sourceRepo, "remote", "add", "origin", remote);
    git(sourceRepo, "push", "origin", "main");
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    git(sandbox, "clone", "--mirror", remote, mirror);
    fs.writeFileSync(shim, `#!/bin/sh
set -eu
case " $* " in
  *" fetch "*)
    if [ ! -f ${quoted(attempts)} ]; then
      echo first > ${quoted(attempts)}
      (sleep 120) &
      sleep_pid=$!
      echo "$sleep_pid" > ${quoted(childPidFile)}
      ${quoted(process.execPath)} -e ${quoted(`import fs from "node:fs"; import { captureProcessIdentity } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lib/processIdentity.ts"))}; fs.writeFileSync(process.argv[1], JSON.stringify(captureProcessIdentity(Number(process.argv[2]))));`)} ${quoted(`${childPidFile}.identity`)} "$sleep_pid"
      wait
    fi
    echo retry >> ${quoted(attempts)}
    ;;
esac
exec /usr/bin/git "$@"
`, { mode: 0o700 });

    const child = Bun.spawn(["/usr/bin/setsid", "--wait", process.execPath, bootstrap, "origin/main"], {
      cwd: path.resolve(import.meta.dir, ".."),
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        LLV_STATE_DIR: state,
        LLV_VIEWER_CANONICAL_REMOTE: remote,
        LLV_VIEWER_PORT: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), 40_000); });
    const result = await Promise.race([child.exited, timeout]);
    if (result === "timeout") {
      child.kill("SIGKILL");
      await child.exited;
    } else if (timer) clearTimeout(timer);
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();

    expect(result).not.toBe("timeout");
    expect(result).toBe(1); // The real plan reaches its expected no-live-predecessor fence.
    expect(stdout).toContain(revision);
    expect(stderr).toContain("no running runtime-host container owns the singleton fence");
    expect(fs.readFileSync(attempts, "utf8")).toBe("first\nretry\n");
    const childPid = Number(fs.readFileSync(childPidFile, "utf8"));
    const stateLine = fs.existsSync(`/proc/${childPid}/stat`) ? fs.readFileSync(`/proc/${childPid}/stat`, "utf8") : "";
    expect(stateLine.split(" ")[2] === "Z" || !stateLine).toBe(true);
    expect(git("/", "--git-dir", mirror, "rev-parse", "refs/heads/main")).toBe(revision);
  } finally {
    stopRecordedSleep(childPidFile);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 45_000);
