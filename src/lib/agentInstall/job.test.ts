import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { procBackend } from "@/lib/proc";
import { descendantPids } from "@/lib/proc/memory";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "@/lib/processIdentity";
import { signalFixtureIdentity } from "@/lib/testing/fixtureProcess";

import { AgentInstaller, downloadScript, InstallCanceled, InstallError, type AgentInstallPorts, type InstallJobRecord } from "./job";
import { installFixturePorts, scriptSources, VIEWER_ONLY, type InstallFixtureClock } from "./job.fixture";
import { signalRecordedGroup } from "./runner";
import type { InstallJobView } from "./sources";

/* The job against a stub server on a port the system assigns. Every home is a fresh folder under the temp root, and no
   test asks a vendor for anything. */

const VERSIONED = (name: string, version: string) => `#!/usr/bin/env bash
set -e
echo "Installing into $HOME/.local/bin"
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho "${version}"\\n' > "$HOME/.local/bin/${name}"
chmod +x "$HOME/.local/bin/${name}"
env > "$HOME/installer.env"
echo "Done"
`;
/* Holds its group open: a background child, both pids on record, then a wait for the file that lets it finish. */
const HELD = `#!/usr/bin/env bash
sleep 300 &
echo $! > "$HOME/child.pid"
echo $$ > "$HOME/leader.pid"
echo "started"
while [ ! -e "$HOME/go" ]; do sleep 0.05; done
kill $! 2>/dev/null
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho "2.1.334 (Claude Code)"\\n' > "$HOME/.local/bin/claude"
chmod +x "$HOME/.local/bin/claude"
`;

type Served = { status?: number; body: string; type?: string };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function work(routes: Record<string, Served>, overrides: Partial<AgentInstallPorts> = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-install-")));
  const requests: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
    const pathname = new URL(request.url).pathname;
    requests.push(pathname);
    const served = routes[pathname];
    return served ? new Response(served.body, { status: served.status ?? 200, headers: { "content-type": served.type ?? "text/x-shellscript" } }) : new Response("not found", { status: 404 });
  } });
  const base = `http://127.0.0.1:${server.port}`;
  const clock: InstallFixtureClock = { now: 1_700_000_000_000 };
  const ports = installFixturePorts(root, base, clock, overrides);
  const installer = new AgentInstaller(ports);
  /* Only what this test started is stopped: each pid its own installer script writes down is recorded with its
     start identity as soon as it appears, and only that recorded identity is ever signalled. The runner leaves a
     guard in each installer's group, which outlives a leader that was ended alone by up to a second, so every
     process descending from a leader recorded alive is recorded as well, and each recorded group is ended whole. */
  const reported = new Map<number, ProcessIdentity>();
  const leaders: ProcessIdentity[] = [];
  const members = new Map<string, ProcessIdentity>();
  const recordReported = () => {
    for (const name of ["leader.pid", "child.pid"]) {
      const pid = pidAt(path.join(ports.home, name));
      if (!pid || reported.has(pid)) continue;
      const identity = captureProcessIdentity(pid);
      reported.set(pid, identity);
      if (name === "leader.pid") leaders.push(identity);
    }
    const live = leaders.filter((leader) => identityRuns(leader));
    if (!live.length) return;
    const parents = procBackend.ppidMap();
    for (const leader of live) {
      for (const pid of descendantPids(leader.pid, parents)) {
        const identity = captureProcessIdentity(pid);
        /* Recorded only while the leader that started it still runs, so the edge is the installer's own. */
        if (identity.startIdentity && identityRuns(leader)) members.set(`${pid}:${identity.startIdentity}`, identity);
      }
    }
  };
  const recording = setInterval(recordReported, 20);
  const reportedIdentity = (pid: number) => { recordReported(); return reported.get(pid); };
  cleanups.push(async () => {
    clearInterval(recording);
    recordReported();
    try {
      for (const leader of leaders) signalRecordedGroup(leader, "SIGKILL");
      const owned = [...reported.values(), ...members.values()];
      for (const identity of owned) signalFixtureIdentity(identity, "SIGKILL");
      await until(() => !owned.some((identity) => identityRuns(identity)), "the recorded installer processes to end", 5_000);
    } finally {
      await server.stop(true);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const record = (operationId: string) => JSON.parse(fs.readFileSync(path.join(ports.directory, operationId, "job.json"), "utf8")) as InstallJobRecord;
  const settle = async (view: InstallJobView) => { await installer.settled(view.operationId); return installer.get(view.operationId, true)!; };
  return { root, base, clock, ports, installer, requests, record, settle, reportedIdentity, home: ports.home };
}

const pidAt = (file: string): number | null => { try { return Number(fs.readFileSync(file, "utf8").trim()) || null; } catch { return null; } };
const running = (pid: number) => procBackend.pidAlive(pid) && !procBackend.processExited(pid);
/* A recorded process still runs: the same start identity, and not yet a zombie. */
const identityRuns = (identity: ProcessIdentity) => processIdentityStatus(identity) === "alive" && !procBackend.processExited(identity.pid);
async function until(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
/* A process the job never started, in its own group: a stop that reached further than the job's own group would end it. */
function bystander(): ChildProcess {
  const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  return child;
}

describe("the install job", () => {
  test("downloads the script to its own folder, records its path and SHA-256, runs it and finds the program", async () => {
    const script = VERSIONED("claude", "2.1.334 (Claude Code)");
    const { installer, record, settle, requests, ports, home, clock } = work({ "/claude/install.sh": { body: script } });
    const started = installer.start("claude");
    expect(started).toMatchObject({ operationId: "operation-0001", program: "claude", state: "running", step: "download", elapsedMs: 0, failure: null });
    clock.now += 7_900;
    const ended = await settle(started);
    expect(ended).toMatchObject({ state: "succeeded", step: "check", elapsedMs: 7_900, failure: null });
    expect(requests).toEqual(["/claude/install.sh"]);
    const row = record(started.operationId);
    const file = path.join(ports.directory, started.operationId, "install.sh");
    expect(row.script).toEqual({ path: file, sha256: createHash("sha256").update(script).digest("hex"), bytes: Buffer.byteLength(script) });
    /* The file on record is the file that ran. */
    expect(fs.readFileSync(file, "utf8")).toBe(script);
    expect(row.source).toBe(ports.sources.claude.kind === "script" ? ports.sources.claude.url : "");
    expect(row.installed).toEqual({ path: "~/.local/bin/claude", version: "2.1.334" });
    expect(row.process?.pid).toBeGreaterThan(0);
    /* Details name the address, the folder and the installer's own last lines, with the home as "~". */
    expect(ended.details).toMatchObject({ source: row.source, folder: "~/.local/bin", sha256: row.script!.sha256 });
    expect(ended.details!.log).toContain("Installing into ~/.local/bin");
    expect(ended.details!.log.join("\n")).not.toContain(home);
    /* The installer kept the home, and was handed nothing of the Viewer's own. */
    const env = fs.readFileSync(path.join(home, "installer.env"), "utf8");
    expect(env).toContain(`HOME=${home}\n`);
    expect(env).not.toContain("LLV_FIXTURE_SETTING");
    expect(env).not.toContain("OPENAI_API_KEY");
    expect(env).not.toContain(VIEWER_ONLY);
    /* A member's view carries the state and no details. */
    expect(installer.get(started.operationId, false)).toMatchObject({ state: "succeeded", details: null });
  });

  test("a second start joins the running install, and each program has its own", async () => {
    const { installer, home, requests, settle } = work({ "/claude/install.sh": { body: HELD }, "/agy/install.sh": { body: VERSIONED("agy", "1.5.17") } });
    const first = installer.start("claude");
    await until(() => installer.get(first.operationId, false)?.step === "install", "the installer to run");
    const second = installer.start("claude");
    expect(second.operationId).toBe(first.operationId);
    expect(second.step).toBe("install");
    const other = installer.start("antigravity");
    expect(other.operationId).toBe("operation-0002");
    expect(await settle(other)).toMatchObject({ program: "antigravity", state: "succeeded" });
    expect(installer.current(false)).toMatchObject({ claude: { operationId: first.operationId, state: "running" }, antigravity: { state: "succeeded" }, codex: null });
    fs.writeFileSync(path.join(home, "go"), "");
    expect(await settle(first)).toMatchObject({ state: "succeeded" });
    expect(requests).toEqual(["/claude/install.sh", "/agy/install.sh"]);
    /* Once it has ended, the next start is a new install. Claude Code is there now, so it finds it and runs nothing. */
    const again = installer.start("claude");
    expect(again.operationId).toBe("operation-0003");
    expect(await settle(again)).toMatchObject({ state: "succeeded", step: "check" });
    expect(requests).toHaveLength(2);
  });

  test("a script over the size limit is never written or run", async () => {
    const { installer, settle, ports, record, home } = work({ "/claude/install.sh": { body: `#!/usr/bin/env bash\ntouch "$HOME/ran"\n${"# padding\n".repeat(8_000)}` } });
    const ended = await settle(installer.start("claude"));
    expect(ended).toMatchObject({ state: "failed", step: "download", failure: { code: "download_failed", exitCode: null, started: false } });
    expect(fs.existsSync(path.join(ports.directory, ended.operationId, "install.sh"))).toBeFalse();
    expect(record(ended.operationId).script).toBeNull();
    expect(fs.existsSync(path.join(home, "ran"))).toBeFalse();
    expect(ended.details!.log.join("\n")).toContain("larger than 65536 bytes");
  });

  test.each([
    ["a refusal from the site", { "/claude/install.sh": { status: 503, body: "busy" } }, "answered 503"],
    ["an answer that is no script", { "/claude/install.sh": { body: "<!doctype html><title>Sign in</title>", type: "text/html" } }, "not a shell script"],
    ["a missing file", {}, "answered 404"],
  ] as Array<[string, Record<string, Served>, string]>)("%s is a failed download and nothing runs", async (_name, routes, reason) => {
    const { installer, settle, record } = work(routes);
    const ended = await settle(installer.start("claude"));
    expect(ended.failure).toEqual({ code: "download_failed", exitCode: null, started: false });
    expect(record(ended.operationId).process).toBeNull();
    expect(ended.details!.log.join("\n")).toContain(reason);
  });

  test("no connection is a failed download", async () => {
    /* A port nothing listens on: the address of a server that was stopped. */
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const dead = `http://127.0.0.1:${closed.port}`;
    await closed.stop(true);
    const { installer, settle, requests } = work({}, { sources: scriptSources(dead) });
    const ended = await settle(installer.start("claude"));
    expect(ended).toMatchObject({ state: "failed", step: "download", failure: { code: "download_failed", exitCode: null, started: false } });
    expect(requests).toEqual([]);
  });

  test("a redirect is followed hop by hop to the script, and a chain without end is a failed download", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-install-")));
    const requests: string[] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
      const pathname = new URL(request.url).pathname;
      requests.push(pathname);
      if (pathname === "/claude/install.sh") return new Response(null, { status: 302, headers: { location: "/releases/latest.sh" } });
      if (pathname === "/releases/latest.sh") return new Response(VERSIONED("claude", "2.1.334 (Claude Code)"));
      return new Response(null, { status: 307, headers: { location: `/loop/${requests.length}` } });
    } });
    cleanups.push(async () => { await server.stop(true); fs.rmSync(root, { recursive: true, force: true }); });
    const installer = new AgentInstaller(installFixturePorts(root, `http://127.0.0.1:${server.port}`));
    const moved = installer.start("claude");
    await installer.settled(moved.operationId);
    expect(installer.get(moved.operationId, false)).toMatchObject({ state: "succeeded" });
    expect(requests).toEqual(["/claude/install.sh", "/releases/latest.sh"]);
    requests.length = 0;
    const looped = installer.start("antigravity");
    await installer.settled(looped.operationId);
    expect(installer.get(looped.operationId, true)).toMatchObject({ state: "failed", failure: { code: "download_failed", started: false } });
    expect(requests).toHaveLength(6);
  });

  test("no hop of the way to the script may leave HTTPS", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-install-")));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, "install.sh");
    const asked: string[] = [];
    /* The vendor's site as a table of answers; nothing here reaches a network. */
    const site = (answers: Record<string, Response>): typeof fetch => (async (input: string | URL | Request) => {
      const address = String(input instanceof Request ? input.url : input);
      asked.push(address);
      return answers[address]?.clone() ?? new Response("gone", { status: 404 });
    }) as typeof fetch;
    const options = { limitBytes: 1024, timeoutMs: 5_000, requireHttps: true, signal: new AbortController().signal };
    const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
    const script = "#!/bin/sh\necho installed\n";
    /* HTTPS all the way, across hosts: followed. */
    expect(await downloadScript("https://vendor.example/install.sh", file, { ...options, fetch: site({
      "https://vendor.example/install.sh": redirect("https://downloads.vendor.example/v2/install.sh"),
      "https://downloads.vendor.example/v2/install.sh": new Response(script),
    }) })).toEqual({ sha256: createHash("sha256").update(script).digest("hex"), bytes: Buffer.byteLength(script) });
    expect(fs.readFileSync(file, "utf8")).toBe(script);
    fs.rmSync(file);
    /* A hop over plain HTTP is refused before it is asked, even when the chain would end on HTTPS again. */
    asked.length = 0;
    await expect(downloadScript("https://vendor.example/install.sh", file, { ...options, fetch: site({
      "https://vendor.example/install.sh": redirect("http://mirror.example/install.sh"),
      "http://mirror.example/install.sh": redirect("https://elsewhere.example/install.sh"),
      "https://elsewhere.example/install.sh": new Response(script),
    }) })).rejects.toMatchObject({ code: "download_failed", message: "the download was redirected away from HTTPS" });
    expect(asked).toEqual(["https://vendor.example/install.sh"]);
    expect(fs.existsSync(file)).toBeFalse();
    /* An address that starts on plain HTTP is asked nothing at all. */
    asked.length = 0;
    await expect(downloadScript("http://vendor.example/install.sh", file, { ...options, fetch: site({}) })).rejects.toMatchObject({ code: "download_failed" });
    expect(asked).toEqual([]);
  });

  test("an address that is not HTTPS is refused before any request", async () => {
    const { installer, settle, requests } = work({ "/claude/install.sh": { body: VERSIONED("claude", "2.1.334") } }, { requireHttps: true });
    const ended = await settle(installer.start("claude"));
    expect(ended.failure).toEqual({ code: "download_failed", exitCode: null, started: false });
    expect(requests).toEqual([]);
  });

  test("a password prompt fails at once on the closed input", async () => {
    const { installer, settle, home } = work({ "/claude/install.sh": { body: `#!/usr/bin/env bash
echo "Checking rights"
if ! read -r -s -p "[sudo] " reply; then echo "nothing to ask on"; exit 9; fi
touch "$HOME/elevated"
` } });
    /* A read that blocked on the input would end as "timeout"; the exit code 9 is the closed input answering at once. */
    const ended = await settle(installer.start("claude"));
    expect(ended).toMatchObject({ state: "failed", step: "install", failure: { code: "installer_failed", exitCode: 9, started: true } });
    expect(fs.existsSync(path.join(home, "elevated"))).toBeFalse();
    expect(ended.details!.log).toContain("nothing to ask on");
  });

  test("an installer that exits with a code fails with that code, and what it left running is stopped", async () => {
    const { installer, settle, home } = work({ "/claude/install.sh": { body: `#!/usr/bin/env bash
sleep 300 &
echo $! > "$HOME/child.pid"
echo "could not unpack"
exit 3
` } });
    const ended = await settle(installer.start("claude"));
    expect(ended.failure).toEqual({ code: "installer_failed", exitCode: 3, started: true });
    const child = pidAt(path.join(home, "child.pid"))!;
    await until(() => !running(child), "the failed installer's child to stop");
  });

  test("an installer past its time limit is stopped with its whole group", async () => {
    const { installer, settle, home } = work({ "/claude/install.sh": { body: HELD } }, { runTimeoutMs: 400 });
    const other = bystander();
    const ended = await settle(installer.start("claude"));
    expect(ended).toMatchObject({ state: "failed", step: "install", failure: { code: "timeout", exitCode: null, started: true } });
    const leader = pidAt(path.join(home, "leader.pid"))!, child = pidAt(path.join(home, "child.pid"))!;
    await until(() => !running(leader) && !running(child), "the timed-out group to stop");
    expect(running(other.pid!)).toBeTrue();
    expect(fs.existsSync(path.join(home, ".local/bin/claude"))).toBeFalse();
  });

  test("Cancel ends the process group the job recorded, and nothing else", async () => {
    const { installer, home, record } = work({ "/claude/install.sh": { body: HELD } });
    const other = bystander();
    const started = installer.start("claude");
    await until(() => pidAt(path.join(home, "leader.pid")) !== null, "the installer to write its pids");
    const leader = pidAt(path.join(home, "leader.pid"))!, child = pidAt(path.join(home, "child.pid"))!;
    expect(record(started.operationId).process?.pid).toBe(leader);
    const ended = await installer.cancel(started.operationId);
    expect(ended).toMatchObject({ state: "canceled", failure: null });
    await until(() => !running(leader) && !running(child), "the canceled group to stop");
    expect(running(other.pid!)).toBeTrue();
    expect(record(started.operationId).state).toBe("canceled");
    /* A cancel of an install that has ended, and of one that never was, changes nothing. */
    expect(await installer.cancel(started.operationId)).toMatchObject({ state: "canceled" });
    expect(await installer.cancel("operation-9999")).toBeNull();
    /* The row is free again. */
    expect(installer.start("claude").operationId).toBe("operation-0002");
  });

  test("a cancel during the download starts no installer", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-install-")));
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch() { await held; return new Response(VERSIONED("claude", "2.1.334")); } });
    cleanups.push(async () => { release(); await server.stop(true); fs.rmSync(root, { recursive: true, force: true }); });
    const ports = installFixturePorts(root, `http://127.0.0.1:${server.port}`);
    const installer = new AgentInstaller(ports);
    const started = installer.start("claude");
    expect(await installer.cancel(started.operationId)).toMatchObject({ state: "canceled", step: "download" });
    expect(fs.existsSync(path.join(ports.home, ".local/bin/claude"))).toBeFalse();
    expect(fs.existsSync(path.join(ports.directory, started.operationId, "install.sh"))).toBeFalse();
  });

  test("less than 1 GB free stops the install before anything is downloaded", async () => {
    const { installer, settle, requests } = work({ "/claude/install.sh": { body: VERSIONED("claude", "2.1.334") } }, { freeBytes: () => 1024 * 1024 * 1024 - 1 });
    expect((await settle(installer.start("claude"))).failure).toEqual({ code: "no_space", exitCode: null, started: false });
    expect(requests).toEqual([]);
  });

  test("a system with no build is refused before anything is downloaded", async () => {
    const { installer, settle, requests } = work({ "/claude/install.sh": { body: VERSIONED("claude", "2.1.334") } }, { arch: "riscv64" });
    expect((await settle(installer.start("claude"))).failure).toEqual({ code: "unsupported_platform", exitCode: null, started: false });
    expect(requests).toEqual([]);
  });

  test("an installer that finishes without the program is its own failure", async () => {
    const { installer, settle } = work({ "/agy/install.sh": { body: "#!/usr/bin/env bash\necho \"Installed\"\n" } });
    const ended = await settle(installer.start("antigravity"));
    expect(ended).toMatchObject({ state: "failed", step: "check", failure: { code: "not_found_after_install", exitCode: 0, started: true } });
  });

  test("Codex installs through its package port: the steps, a failure with its code, a cancel and the time limit", async () => {
    const calls: string[] = [];
    let mode: "ok" | "exit" | "hold" = "ok";
    const packagePort: AgentInstallPorts["installPackage"] = async (program, source, context) => {
      calls.push(`${program}:${source.kind === "package" ? source.name : ""}`);
      if (mode === "exit") throw new InstallError("installer_failed", { exitCode: 23, started: true });
      if (mode === "hold") await new Promise<never>((_, reject) => context.signal.addEventListener("abort", () => reject(new InstallCanceled()), { once: true }));
      context.step("install");
      fs.mkdirSync(path.join(context.home, ".local/bin"), { recursive: true });
      fs.writeFileSync(path.join(context.home, ".local/bin/codex"), "#!/bin/sh\necho 'codex-cli 0.173.0'\n", { mode: 0o755 });
    };
    /* The success, exit and cancel runs have an ample deadline; only the hold that never ends gets a short one, in its own installer. */
    const main = work({}, { installPackage: packagePort });
    mode = "exit";
    expect((await main.settle(main.installer.start("codex"))).failure).toEqual({ code: "installer_failed", exitCode: 23, started: true });
    mode = "hold";
    const held = main.installer.start("codex");
    await until(() => calls.length === 2, "the package install to begin");
    expect(await main.installer.cancel(held.operationId)).toMatchObject({ state: "canceled" });
    /* Left alone, the same hold runs into the job's time limit. */
    const short = work({}, { runTimeoutMs: 300, installPackage: packagePort });
    expect((await short.settle(short.installer.start("codex"))).failure).toEqual({ code: "timeout", exitCode: null, started: true });
    mode = "ok";
    expect(await main.settle(main.installer.start("codex"))).toMatchObject({ state: "succeeded", step: "check" });
    expect(calls).toEqual(Array(4).fill("codex:@openai/codex"));
    expect(main.requests).toEqual([]);
  });

  test("finished installs keep the newest ten folders", async () => {
    const { installer, settle, ports, clock } = work({}, { arch: "riscv64" });
    for (let index = 0; index < 13; index += 1) { clock.now += 1_000; await settle(installer.start("claude")); }
    const kept = fs.readdirSync(ports.directory).sort();
    expect(kept).toEqual(Array.from({ length: 10 }, (_, index) => `operation-${String(index + 4).padStart(4, "0")}`));
    expect(installer.get("operation-0001", true)).toBeNull();
  });
});

describe("the install job across a Viewer restart", () => {
  /* The one-per-program rule and Cancel live in the Viewer's memory, so they are tried against a Viewer that really
     died: another process starts the install and exits, and this one reads what it left. */
  async function diedMidInstall(runTimeoutMs?: number) {
    const made = work({ "/claude/install.sh": { body: HELD } });
    const viewer = spawn(process.execPath, [path.join(import.meta.dir, "job.fixture.ts"), made.root, made.base, ...(runTimeoutMs === undefined ? [] : [String(runTimeoutMs)])], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    viewer.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    viewer.stderr!.on("data", (chunk: Buffer) => { err += chunk.toString(); });
    const code = await new Promise<number | null>((resolve) => viewer.once("exit", resolve));
    if (code !== 0) throw new Error(`the first Viewer exited ${code}: ${err}`);
    await until(() => pidAt(path.join(made.home, "child.pid")) !== null, "the orphaned installer to write its pids");
    for (const name of ["leader.pid", "child.pid"]) made.reportedIdentity(pidAt(path.join(made.home, name))!);
    return { ...made, operationId: out.trim(), leader: pidAt(path.join(made.home, "leader.pid"))!, child: pidAt(path.join(made.home, "child.pid"))! };
  }

  test("the next Viewer joins the install that still runs, and its Cancel ends that group alone", async () => {
    const { installer, operationId, leader, child, requests, record } = await diedMidInstall();
    const other = bystander();
    expect(running(leader)).toBeTrue();
    const joined = installer.start("claude");
    expect(joined).toMatchObject({ operationId, state: "running", step: "install" });
    /* It joined: nothing was downloaded a second time. */
    expect(requests).toEqual(["/claude/install.sh"]);
    expect(await installer.cancel(operationId)).toMatchObject({ state: "canceled" });
    await until(() => !running(leader) && !running(child), "the adopted group to stop");
    expect(running(other.pid!)).toBeTrue();
    expect(record(operationId).state).toBe("canceled");
  }, 30_000);

  test("an install that ends under the next Viewer is checked and reported", async () => {
    const { installer, operationId, home, leader } = await diedMidInstall();
    expect(installer.get(operationId, false)).toMatchObject({ state: "running" });
    fs.writeFileSync(path.join(home, "go"), "");
    await installer.settled(operationId);
    expect(installer.get(operationId, true)).toMatchObject({ state: "succeeded", step: "check" });
    expect(running(leader)).toBeFalse();
  }, 30_000);

  test("the five-minute limit holds with no Viewer: the group ends at its deadline though no route is read and no installer is built", async () => {
    /* The Viewer that started the install died with its timer. Nothing here constructs an installer or reads a route. */
    const { leader, child } = await diedMidInstall(500);
    const other = bystander();
    expect(running(leader)).toBeTrue();
    await until(() => !running(leader) && !running(child), "the group's own limit to end it", 20_000);
    expect(running(other.pid!)).toBeTrue();
  }, 40_000);

  test("an install whose process is gone is closed as failed, and the row is free", async () => {
    const { ports, operationId, home, record, root, base, leader, child, reportedIdentity } = await diedMidInstall();
    /* The installer ends by itself with nothing installed: its group is this test's own, named by the pids it wrote
       and recorded with their identities when they appeared. */
    for (const pid of [child, leader]) { const identity = reportedIdentity(pid); if (identity) signalFixtureIdentity(identity, "SIGKILL"); }
    await until(() => !running(leader) && !running(child), "the installer to end");
    const next = new AgentInstaller(installFixturePorts(root, base, undefined, { operationId: () => "operation-0002" }));
    expect(next.get(operationId, false)).toBeNull();
    expect(record(operationId)).toMatchObject({ state: "failed", failure: { code: "installer_failed", exitCode: null, started: true } });
    expect(fs.existsSync(path.join(home, ".local/bin/claude"))).toBeFalse();
    /* The row is free: the next press is a new install. */
    expect(next.start("claude")).toMatchObject({ operationId: "operation-0002", state: "running" });
    expect(await next.cancel("operation-0002")).toMatchObject({ state: "canceled" });
    expect(fs.readdirSync(ports.directory).sort()).toEqual([operationId, "operation-0002"]);
  }, 30_000);
});
