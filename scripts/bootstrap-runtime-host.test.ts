import { signalFixtureIdentity } from "../src/lib/testing/fixtureProcess";
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { parseArguments, prepareRuntimeHostBootstrap } from "./bootstrap-runtime-host";
import { renderRuntimeHostBootstrapPlan } from "../src/runtime-host/hostBootstrap";
import { stageRuntimeHostSuccessorContainer, type RuntimeHostSuccessorPorts } from "../src/runtime-host/hostSuccessor";
import type { RuntimeHostHandoffIntent } from "../src/runtime-host/hostRelease";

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

test("bootstrap plans and stages the current service file and refuses to resume a stale stage", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-service-"));
  const file = path.join(root, "service.env");
  const remote = "LLV_VIEWER_CANONICAL_REMOTE";
  const pluginKey = ["FIXTURE", "API", "KEY"].join("_");
  const target = { mode: "stage" as const, revision: "a".repeat(40), image: "fixture:successor", stableEndpoint: "http://127.0.0.1:1" };
  const original = {
    Name: "/fixture-predecessor", Image: "fixture-original-image", State: { Pid: 42 },
    Config: { Image: "fixture:original", Cmd: ["serve"], Env: [
      `${remote}=old-location`, "REMOVED_SETTING=yes", "LLV_RUNTIME_EVENTS=1", "IMAGE_DEFAULT=1", `LLV_ENV_FILE=${file}`,
    ] },
  };
  let intent: RuntimeHostHandoffIntent | null = null;
  let created: string[] = [];
  const calls: string[][] = [];
  const ports: RuntimeHostSuccessorPorts = {
    docker: async (argv) => {
      calls.push(argv);
      if (argv[0] === "image") return argv.includes("--format") ? JSON.stringify(["IMAGE_DEFAULT=1"]) : "[]";
      if (argv[0] === "tag" || argv[1] === "update" || argv[1] === "start") return "";
      if (argv[1] === "ls") return "original-id";
      if (argv[1] === "inspect" && argv[2] === "original-id") return JSON.stringify([original]);
      if (argv[0] === "run") {
        created = argv;
        return "successor-id";
      }
      if (argv[1] === "inspect" && created.length) {
        const values = (flag: string) => created.filter((_, i) => created[i - 1] === flag);
        return JSON.stringify([{
          Id: "successor-id", Image: "fixture-successor-image", State: { Running: true, Status: "running" },
          Config: {
            Image: target.image, Env: [...values("-e"), "IMAGE_DEFAULT=1"],
            Labels: Object.fromEntries(values("--label").map((pair) => pair.split("="))),
          },
        }]);
      }
      throw new Error("unexpected fixture Docker operation");
    },
    fenceOwnerPid: () => 42,
    readHandoffIntent: () => intent,
    writeHandoffIntent: (value) => { intent = value; },
    clearHandoffIntent: () => { intent = null; },
    readRelease: () => null, writeRelease: () => {},
    now: () => "2026-01-01T00:00:00.000Z", wait: async () => {},
  };
  try {
    fs.writeFileSync(file, [
      `${remote}="new=location"`, "EMPTY_SETTING=", "LLV_AGENT_REGISTRY_SQLITE=read",
      `${pluginKey}=fixture`, "DELEGATUS_RUNTIME_HOST_REVISION=obsolete",
    ].join("\n"));
    const { plan, bootstrapEnvironment } = await prepareRuntimeHostBootstrap(target, ports, {});
    const rendered = renderRuntimeHostBootstrapPlan(plan);
    expect(plan.changedEnvironmentKeys).toEqual(["EMPTY_SETTING", "LLV_AGENT_REGISTRY_SQLITE", remote, "REMOVED_SETTING"]);
    expect(rendered).toContain(plan.changedEnvironmentKeys.join(", "));
    expect(rendered).not.toContain("old-location");
    expect(rendered).not.toContain("new=location");
    const candidate = { ...target, container: plan.successorContainer, endpoint: target.stableEndpoint };
    const stage = (environment: typeof bootstrapEnvironment) => stageRuntimeHostSuccessorContainer(candidate, "fixture:runtime", ports, {
      fenceWait: "parked", bootstrapEnvironment: environment,
    });
    await stage(bootstrapEnvironment);
    const entries = created.filter((_, i) => created[i - 1] === "-e");
    expect(entries).toContain(`${remote}=new=location`);
    expect(entries).toContain("LLV_RUNTIME_EVENTS=1");
    expect(entries).toContain("EMPTY_SETTING=");
    expect(entries).toContain("LLV_AGENT_REGISTRY_SQLITE=read");
    expect(entries).toContain(`LLV_RUNTIME_HOST_REVISION=${target.revision}`);
    expect(entries.some((entry) => entry.startsWith("REMOVED_SETTING=") || entry.startsWith(`${pluginKey}=`)
      || entry.startsWith("DELEGATUS_RUNTIME_HOST_REVISION="))).toBe(false);

    await stage(bootstrapEnvironment);
    fs.writeFileSync(file, "EMPTY_SETTING=\nLLV_AGENT_REGISTRY_SQLITE=read\n");
    const revised = await prepareRuntimeHostBootstrap(target, ports, {});
    const beforeRetry = calls.length;
    await expect(stage(revised.bootstrapEnvironment)).rejects.toThrow(`bootstrap plan for keys: ${remote}`);
    expect(calls.slice(beforeRetry).some((args) => args[1] === "start" || args[1] === "update")).toBe(false);

    fs.writeFileSync(file, 'UNTERMINATED="private-fixture\n');
    await expect(prepareRuntimeHostBootstrap(target, ports, {})).rejects.toThrow(
      "could not resolve the runtime-host service env file with Docker Compose",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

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
