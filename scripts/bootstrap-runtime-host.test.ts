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
import type { RuntimeHostHandoffIntent, RuntimeHostReleaseRecord } from "../src/runtime-host/hostRelease";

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
    ["LLV_VIEWER_CANONICAL_REMOTE", "old-location"], ["REMOVED_SETTING", "yes"],
    ["IMAGE_DEFAULT", "old"], ["LABEL", "cost$5"],
  ]);
  const target = { revision: "a".repeat(40), image: "fixture:successor", stableEndpoint: "http://127.0.0.1:1" };
  const originalLabels: Record<string, string> = { "com.docker.compose.project.working_dir": root };
  let intent: RuntimeHostHandoffIntent | null = null;
  let release: RuntimeHostReleaseRecord | null = null;
  let generation = 0;
  let ownerPid = 42;
  let created: string[] = [];
  const state = { imageExists: true, failRun: false, loseFenceOnRearm: false, extraEnv: [] as string[], labels: {} as Record<string, string> };
  const defaults = ["IMAGE_DEFAULT=new"];
  const calls: string[][] = [];
  const values = (flag: string) => created.filter((_, i) => created[i - 1] === flag);
  const ports: RuntimeHostSuccessorPorts = {
    docker: async (args) => {
      calls.push(args);
      if (args[0] === "image" && args.at(-1) === target.image) {
        if (!state.imageExists) throw new Error("No such image");
        return args.includes("--format") ? JSON.stringify(defaults) : "[]";
      }
      if (state.loseFenceOnRearm && args[1] === "update" && args.includes("unless-stopped")) ownerPid = 43;
      if (args[0] === "tag" || args[1] === "update" || args[1] === "start") return "";
      if (args[1] === "ls") return "original-id";
      if (args[1] === "inspect" && args[2] === "original-id") {
        return JSON.stringify([{
          Name: "/fixture-predecessor", State: { Pid: 42 },
          Config: { Image: "fixture:original", Cmd: ["serve"], Labels: originalLabels,
            Env: Array.from(originalEnv, ([key, value]) => `${key}=${value}`) },
        }]);
      }
      if (args[0] === "run") {
        if (state.failRun) throw new Error("fixture create interrupted");
        if (created.length) throw new Error("Conflict");
        generation++;
        created = args;
        return `successor-${generation}`;
      }
      if (args[1] === "rm" && args.at(-1) === `successor-${generation}`) {
        created = [];
        return "";
      }
      if (args[1] === "inspect") {
        if (!created.length || args[2] !== values("--name")[0]) throw new Error("No such container");
        const env = environmentMap([...defaults, "http_proxy=client-proxy", "NO_PROXY=client-bypass", ...values("-e"), ...state.extraEnv]);
        return JSON.stringify([{
          Id: `successor-${generation}`, State: { Running: true, Status: "running" },
          Config: {
            Image: target.image, Env: Array.from(env, ([key, value]) => `${key}=${value}`),
            Labels: { ...Object.fromEntries(environmentMap(values("--label"))), ...state.labels },
          },
        }]);
      }
      throw new Error("unexpected fixture Docker operation");
    },
    fenceOwnerPid: () => ownerPid,
    readHandoffIntent: () => intent, writeHandoffIntent: value => { intent = value; },
    clearHandoffIntent: () => { intent = null; },
    readRelease: () => release, writeRelease: value => { release = value; },
    now: () => "2026-01-01T00:00:00.000Z", wait: async () => {},
  };
  const prepare = (mode: RuntimeHostBootstrapMode = "stage", shell = {}) => prepareRuntimeHostBootstrap({ ...target, mode }, ports, shell);
  async function execute(prepared: Awaited<ReturnType<typeof prepare>>) {
    const { plan, bootstrapEnvironment } = prepared;
    const candidate = { ...target, container: plan.successorContainer, endpoint: target.stableEndpoint };
    return executeRuntimeHostBootstrap(plan, candidate, {
      stageSuccessor: identity => stageRuntimeHostSuccessorContainer(identity, "fixture:runtime", ports, {
        fenceWait: "parked", bootstrapEnvironment,
      }),
      stopPredecessor: async id => { expect(id).toBe("original-id"); ownerPid = 43; },
      successorPid: () => 43, fenceOwnerPid: ports.fenceOwnerPid, log: () => {}, sleep: async () => {},
    });
  }
  return { root, file, originalEnv, originalLabels, defaults, state, calls, prepare, execute, values,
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
    "DOUBLE", "EMPTY_SETTING", "IMAGE_DEFAULT", "LLV_AGENT_REGISTRY_SQLITE", "LLV_RUNTIME_HOST_SOCKET", remote, "REMOVED_SETTING",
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

test("nested Viewer Compose retains the original shell opt-outs and transcription backend after hand-over", async () => {
  const fixture = serviceFixture();
  const compose = (environment: Record<string, string>) => {
    const result = Bun.spawnSync(["docker", "compose", "--profile", "*", "config", "--format", "json"], {
      cwd: path.join(import.meta.dir, ".."), env: { PATH: process.env.PATH, HOME: fixture.root, ...environment },
      stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString()).services;
  };
  const original = compose({ DO_NOT_TRACK: "1", LLV_TELEMETRY: "0", LLV_TRANSCRIBE_BACKEND: "local", LLV_ENV_FILE: fixture.file });
  for (const key of ["DO_NOT_TRACK_OVERRIDE", "DELEGATUS_TELEMETRY_OVERRIDE", "LLV_TRANSCRIBE_BACKEND"]) {
    fixture.originalEnv.set(key, original["runtime-host"].environment[key]);
  }
  fixture.originalEnv.set("DO_NOT_TRACK", "obsolete");
  expect((await fixture.execute(await fixture.prepare("hand-over"))).handedOver).toBe(true);
  const successor = Object.fromEntries(environmentMap(fixture.values("-e")));
  foldDelegatusEnvironment(successor);
  expect(successor.DO_NOT_TRACK).toBeUndefined();
  expect(compose(successor).viewer.environment).toMatchObject({
    DO_NOT_TRACK_OVERRIDE: "1", DELEGATUS_TELEMETRY_OVERRIDE: "0", LLV_TRANSCRIBE_BACKEND: "local",
  });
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
