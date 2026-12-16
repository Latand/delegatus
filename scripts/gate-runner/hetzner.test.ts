import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloudVersion, packUpload, parseControl, remoteEnvironment, resolveTarget, ship } from "./client";
import { git } from "./harness.fixture";
import { api, browserScript, cloudInit, install, locked, overloaded, reconcile, schedule, Scrubber, tidy, waiters, type Controller, type Job, type Scheduler, type Server, type Settings } from "./hetzner";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const start = Date.UTC(2026, 0, 1);
const linux = process.platform === "linux";
function fixture() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-"));
  roots.push(stateDir);
  const c: Settings = {
    stateDir, identityFile: path.join(stateDir, "identity"), tokenFile: path.join(stateDir, "private"),
    sshKey: 1, repository: "repo", bunPackage: "bun-{version}", api: "",
    label: "group=checks", location: "region", serverType: "size", lockFile: path.join(stateDir, "heavy"),
    loadAbove: 16, waitersAbove: 2, idleSeconds: 1800,
  };
  const server: Server = {
    id: 1, created: new Date(start).toISOString(), server_type: { name: c.serverType },
    location: { name: c.location }, labels: { group: "checks" }, public_net: { ipv4: null },
  };
  const events: string[] = [];
  const state = { now: start, servers: [] as Server[], creates: [] as object[] };
  const control: Controller = {
    now: () => state.now, timer: on => events.push(on ? "arm" : "stop"), report: line => events.push(line),
    request: async (method, resource, body) => {
      events.push(method);
      if (method === "GET") {
        expect(resource).toBe("/servers?label_selector=group%3Dchecks");
        return { servers: state.servers, meta: { pagination: { next_page: null } } };
      }
      if (method === "DELETE") {
        expect(resource).toBe("/servers/" + server.id);
        state.servers = [];
        return {};
      }
      expect(resource).toBe("/servers");
      state.creates.push(body!);
      state.servers.push(server);
      return { server };
    },
  };
  const job: Job = { init: () => "setup", run: async (_server, activity) => { activity.begin(); events.push("run"); return 17; } };
  return { c, server, events, state, control, job };
}

test("missing settings preserve local admission, explicit off also disables a target", () => {
  const { c } = fixture();
  const env = { LLV_GATE_RUNNER_CONFIG: path.join(c.stateDir, "config") };
  expect(resolveTarget(env)).toBeNull();
  fs.writeFileSync(env.LLV_GATE_RUNNER_CONFIG, JSON.stringify({ hetzner: c }));
  expect(resolveTarget(env)).toHaveProperty("off");
  expect(resolveTarget({ ...env, LLV_GATE_RUNNER: "off" })).toHaveProperty("off");
  expect(() => api(c)).toThrow("unsafe cloud API");
  expect(remoteEnvironment({ HCLOUD_TOKEN: "private", LLV_GATE_RUNNER_CONFIG: c.tokenFile }, c.stateDir, c.stateDir)).toEqual({ env: {}, outputs: {} });
});

test("strict load or waiter threshold counts distinct blocked processes on the configured inode", () => {
  const { c } = fixture();
  const locks = [
    "2: FLOCK ADVISORY WRITE 1 08:02:31 0 EOF",
    "2: -> FLOCK ADVISORY WRITE 2 08:02:31 0 EOF",
    "2:  -> FLOCK ADVISORY WRITE 2 08:02:31 0 EOF",
    "2:   -> FLOCK ADVISORY WRITE 3 08:02:31 0 EOF",
    "3: -> FLOCK ADVISORY WRITE 4 08:03:31 0 EOF",
    "4: -> FLOCK ADVISORY WRITE 5 08:02:32 0 EOF",
  ];
  const count = () => waiters(locks.join("\n"), 0x802, BigInt(31));
  expect(count()).toBe(2);
  expect(overloaded(c, 16, count)).toBeFalse();
  expect(overloaded(c, 16.01, count)).toBeTrue();
  locks.push("2:    -> FLOCK ADVISORY WRITE 6 08:02:31 0 EOF");
  expect(overloaded(c, 0, count)).toBeTrue();
  expect(overloaded(c, 0)).toBeFalse();
});

test.if(linux)("the timer and final list precede the only create, reusing the machine preserves failure codes", async () => {
  const { c, events, state, control, job } = fixture();
  expect(await reconcile(c, control, job)).toBe(17);
  expect(events).toEqual(["GET", "arm", "GET", "POST", "created " + new Date(start).toISOString(), "run"]);
  expect(state.creates[0]).toMatchObject({ server_type: c.serverType, location: c.location, labels: { group: "checks" }, ssh_keys: [c.sshKey], user_data: "setup" });
  expect(await reconcile(c, control, job)).toBe(17);
  expect(state.creates).toHaveLength(1);
});

test.if(linux)("a competing create, an incomplete list and a mismatched server cannot add a server", async () => {
  const { c, server, events, state, control, job } = fixture();
  control.timer = () => { state.servers = [server]; };
  await reconcile(c, control, job);
  expect(events).toEqual(["GET", "GET", "run"]);
  state.servers.push({ ...server, id: 2 });
  await expect(reconcile(c, control, job)).rejects.toThrow("single labelled");
  state.servers = [{ ...server, labels: {} }];
  await expect(reconcile(c, control, "delete")).rejects.toThrow("does not match");
  control.request = async () => ({ servers: [], meta: { pagination: { next_page: 2 } } });
  await expect(reconcile(c, control, job)).rejects.toThrow("single labelled");
  expect(state.creates).toHaveLength(0);
  expect(events).not.toContain("DELETE");
});

test.if(linux)("a refused create stops with its exact reason and never changes size", async () => {
  const { c, events, control, job } = fixture();
  const request = control.request;
  let attempts = 0;
  control.request = async (method, resource, body) => {
    if (method === "POST") { attempts++; throw new Error("dedicated core limit exceeded"); }
    return request(method, resource, body);
  };
  await expect(reconcile(c, control, job)).rejects.toThrow("dedicated core limit exceeded");
  expect(attempts).toBe(1);
  expect(events).not.toContain("run");
});

test.if(linux)("a second controller waits on the machine lock and an idle sweep skips an active run", async () => {
  const { c, events, state, control, job } = fixture();
  let next: Promise<number> | undefined;
  await reconcile(c, control, { ...job, run: async (_server, activity) => {
    activity.begin();
    state.now += 2_000_000;
    next = reconcile(c, control, job);
    expect(await locked(c, false, async () => true)).toBeUndefined();
    await reconcile(c, control, "sweep");
    expect(events).not.toContain("DELETE");
    expect(events).not.toContain("run");
    return 0;
  } });
  expect(await next).toBe(17);
  expect(state.creates).toHaveLength(1);
});

test.if(linux)("idle time starts at completion, deletion is confirmed before removing host trust", async () => {
  const { c, events, state, control, job, server } = fixture();
  const hosts = path.join(c.stateDir, server.id + ".known_hosts");
  await reconcile(c, control, { ...job, run: async (_server, activity) => { activity.begin(); fs.writeFileSync(hosts, ""); state.now += 900_000; return 0; } });
  state.now += 1_799_999;
  await reconcile(c, control, "sweep");
  expect(events).not.toContain("DELETE");
  state.now++;
  const request = control.request;
  control.request = async (method, ...args) => {
    if (method === "DELETE") throw new Error("unavailable");
    return request(method, ...args);
  };
  await expect(reconcile(c, control, "sweep")).rejects.toThrow("unavailable");
  expect(fs.existsSync(hosts)).toBeTrue();
  control.request = request;
  await reconcile(c, control, "sweep");
  expect(events.slice(-4)).toEqual(["DELETE", "GET", "deleted " + new Date(state.now).toISOString(), "stop"]);
  expect(fs.existsSync(hosts)).toBeFalse();
});

test.if(linux)("a new process recovers both a lost create reply and a crash inside an owned run", async () => {
  const { c, events, state, control, server } = fixture();
  state.servers = [server];
  const script = `
    import { reconcile } from "./hetzner";
    const server = ${JSON.stringify(server)};
    await reconcile(${JSON.stringify(c)}, {
      request: async () => ({ servers: [server], meta: { pagination: { next_page: null } } }),
      now: () => ${start + 600_000}, timer() {}, report() {},
    }, { init: () => "", run: async (_server, activity) => { activity.begin(); process.exit(42); } });
  `;
  const child = spawnSync(process.execPath, ["-e", script], { cwd: import.meta.dir, encoding: "utf8", timeout: 3000 });
  expect(child.status, child.stderr).toBe(42);
  state.now += 1_800_000;
  await reconcile(c, control, "sweep");
  expect(events).not.toContain("DELETE");
  state.now += 600_000;
  await reconcile(c, control, "sweep");
  expect(state.servers).toHaveLength(0);
  state.servers = [server];
  await reconcile(c, control, "sweep");
  expect(events.filter(e => e === "DELETE")).toHaveLength(2);
});

test("cloud-init contains only the public key material, with a numeric pin", () => {
  const { c } = fixture();
  fs.writeFileSync(c.identityFile + ".pub", ["ssh-ed25519", "AAAA", "comment"].join(" "));
  fs.writeFileSync(c.identityFile, "private");
  const data = cloudInit(c, "2.3.4");
  expect(data).not.toContain("private");
  expect(data).not.toContain("comment");
  expect(data).toContain("bun-2.3.4");
  expect(() => cloudInit(c, "2.3.4'")).toThrow("invalid Bun pin");
});

test("a real captured commit refuses dirty inputs and deleted environment files in bundle history", () => {
  const { c } = fixture();
  const root = path.join(c.stateDir, "tree");
  fs.mkdirSync(root);
  git(root, "init", "--quiet");
  const commit = () => {
    git(root, "add", "-f", ".");
    git(root, "commit", "--quiet", "-m", "fixture");
    return git(root, "rev-parse", "HEAD");
  };
  fs.writeFileSync(path.join(root, "Dockerfile"), "RUN npm install -g bun@2.3.4\n");
  const base = commit();
  git(root, "update-ref", "refs/remotes/origin/main", base);
  const version = () => {
    const shipment = ship({ kind: "git", root }, fs.mkdtempSync(path.join(c.stateDir, "ship-")), base);
    return cloudVersion(shipment, shipment.head!);
  };
  expect(version()).toBe("2.3.4");
  const file = path.join(root, ".env.local");
  fs.writeFileSync(file, "fixture");
  expect(version).toThrow("clean commit");
  commit();
  expect(version).toThrow("environment file");
  fs.unlinkSync(file);
  commit();
  expect(version).toThrow("environment file");
});

test("the authenticated end record carries the command interval and peak, preserving legacy results", () => {
  const tree = "a".repeat(40);
  expect(parseControl(`end 4 ${tree} ${start} ${start + 1} 2.5`)).toEqual({
    kind: "end", code: 4, tree, timing: { start, end: start + 1, peakLoad1: 2.5 },
  });
  expect(parseControl(`end 0 ${tree} ${start} ${start - 1} 0`)).toBeNull();
  expect(parseControl(`end 0 ${tree}`)).toEqual({ kind: "end", code: 0, tree });
});

// ------------------------------------------------------------ idle accounting

test.if(linux)("repeated failures before a command starts renew nothing, and a running command stays protected", async () => {
  const { c, events, state, control, job } = fixture();
  const failing: Job = { init: job.init, run: async () => { throw new Error("worker never became ready"); } };
  const outcomes: string[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    await reconcile(c, control, failing).catch(error => outcomes.push((error as Error).message));
    state.now += 600_000;
    await reconcile(c, control, "sweep");
    // Created at minute 0, never used: the sweeps at minutes 10 and 20 spare it, the one at 30 deletes it.
    expect(events.filter(e => e === "DELETE")).toHaveLength(attempt === 2 ? 1 : 0);
  }
  expect(outcomes).toEqual(Array(3).fill("worker never became ready"));
  expect(state.servers).toHaveLength(0);
  expect(events).not.toContain("run");
  expect(fs.readdirSync(c.stateDir).filter(name => /^\d+/.test(name))).toEqual([]);

  // Once a command is running, the same age is protected by the held lock and the
  // activity record, and it is renewed by the command's own end.
  let sweepsDuring = 0;
  await reconcile(c, control, { ...job, run: async (_server, activity) => {
    activity.begin();
    state.now += 3_600_000;
    await reconcile(c, control, "sweep");
    expect(events.filter(e => e === "DELETE")).toHaveLength(1);
    sweepsDuring++;
    return 0;
  } });
  expect(sweepsDuring).toBe(1);
  expect(state.servers).toHaveLength(1);
  state.now += 1_799_999;
  await reconcile(c, control, "sweep");
  expect(state.servers).toHaveLength(1);
  state.now += 1;
  await reconcile(c, control, "sweep");
  expect(state.servers).toHaveLength(0);
});

test.if(linux)("a server whose create reply was lost is reaped from its creation time with no further gate calls", async () => {
  const { c, server, events, state, control } = fixture();
  const request = control.request;
  control.request = async (method, ...args) => {
    const answer = await request(method, ...args);
    if (method === "POST") throw new Error("reply lost");
    return answer;
  };
  await expect(reconcile(c, control, { init: () => "", run: async () => 0 })).rejects.toThrow("reply lost");
  expect(state.servers).toHaveLength(1);
  control.request = request;
  state.now += 1_799_999;
  await reconcile(c, control, "sweep");
  expect(state.servers).toEqual([server]);
  state.now++;
  await reconcile(c, control, "sweep");
  expect(state.servers).toHaveLength(0);
  expect(events.at(-1)).toBe("stop");
});

test.if(linux)("a lost deletion reply or an uncertain confirmation keeps host trust until absence is confirmed", async () => {
  const { c, events, state, control, job, server } = fixture();
  const hosts = path.join(c.stateDir, server.id + ".known_hosts");
  await reconcile(c, control, job);
  fs.writeFileSync(hosts, "");
  state.now += 1_800_000;
  const request = control.request;
  // The provider removes the server, then the reply is lost.
  control.request = async (method, ...args) => {
    const answer = await request(method, ...args);
    if (method === "DELETE") throw new Error("reply lost");
    return answer;
  };
  await expect(reconcile(c, control, "sweep")).rejects.toThrow("reply lost");
  expect(state.servers).toHaveLength(0);
  expect(fs.existsSync(hosts)).toBeTrue();
  // A list that fails proves nothing about absence.
  control.request = async () => { throw new Error("list unavailable"); };
  await expect(reconcile(c, control, "sweep")).rejects.toThrow("list unavailable");
  expect(fs.existsSync(hosts)).toBeTrue();
  expect(fs.existsSync(path.join(c.stateDir, String(server.id)))).toBeTrue();
  // An incomplete list proves nothing either.
  control.request = async () => ({ servers: [], meta: { pagination: { next_page: 2 } } });
  await expect(reconcile(c, control, "sweep")).rejects.toThrow("single labelled");
  expect(fs.existsSync(hosts)).toBeTrue();
  control.request = request;
  events.length = 0;
  await reconcile(c, control, "sweep");
  expect(fs.readdirSync(c.stateDir).filter(name => /^\d+/.test(name))).toEqual([]);
  expect(events).toEqual(["GET", "stop"]);
});

// ------------------------------------------------------------ the independent timer

/** A systemd user manager reduced to what the timer needs: unit state in files. */
function fakeManager(root: string): { sched: Scheduler; active: () => boolean; enabled: () => boolean; reboot: () => void; calls: () => string[] } {
  const state = path.join(root, "manager");
  fs.mkdirSync(state);
  const systemctl = path.join(root, "systemctl");
  fs.writeFileSync(systemctl, `#!/bin/bash
echo "$*" >> ${state}/calls
case "$2" in
  is-active) test -e ${state}/active ;;
  is-enabled) test -e ${state}/enabled ;;
  enable) touch ${state}/active ${state}/enabled ;;
  disable) rm -f ${state}/active ${state}/enabled ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  return {
    sched: { unitDir: path.join(root, "units"), systemctl, runtime: process.execPath },
    active: () => fs.existsSync(path.join(state, "active")),
    enabled: () => fs.existsSync(path.join(state, "enabled")),
    reboot: () => fs.rmSync(path.join(state, "active"), { force: true }),
    calls: () => fs.readFileSync(path.join(state, "calls"), "utf8").trim().split("\n"),
  };
}

const unitCommand = (sched: Scheduler, name: string) => {
  const unit = fs.readFileSync(path.join(sched.unitDir, name), "utf8");
  return [...unit.match(/^ExecStart=(.*)$/m)![1]!.matchAll(/"([^"]*)"/g)].map(m => m[1]!);
};

const valid = (c: Settings): Settings => ({ ...c, api: "https://api.hetzner.cloud/v1", repository: "https://example.invalid/r.git", bunPackage: "https://example.invalid/bun-{version}.tgz" });

test.if(linux)("the idle timer runs a private copy that survives the checkout, a reboot and the settings file", async () => {
  const { c: base, events, state, server, job } = fixture();
  const c = valid(base);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-sched-"));
  roots.push(root);
  const manager = fakeManager(root);
  // A checkout that is later retired: only its copy of hetzner.ts is loaded.
  const checkout = path.join(root, "checkout");
  fs.mkdirSync(checkout);
  fs.copyFileSync(path.join(import.meta.dir, "hetzner.ts"), path.join(checkout, "hetzner.ts"));
  const original = await import(path.join(checkout, "hetzner.ts")) as typeof import("./hetzner");
  const request: Controller["request"] = async (method, resource, body) => {
    events.push(method);
    if (method === "GET") return { servers: state.servers, meta: { pagination: { next_page: null } } };
    if (method === "DELETE") { state.servers = []; return {}; }
    state.creates.push(body!);
    state.servers.push(server);
    throw new Error("reply lost");
  };
  const control = (now: () => number): Controller => ({ request, now, report: () => {}, timer: enable => original.schedule(c, enable, manager.sched) });
  await expect(original.reconcile(c, control(() => start), { ...job, init: () => "" })).rejects.toThrow("reply lost");
  expect(manager.active() && manager.enabled()).toBeTrue();
  const service = fs.readdirSync(manager.sched.unitDir).find(n => n.endsWith(".service"))!;
  const [unitRuntime, unitEntry, unitConfig] = unitCommand(manager.sched, service);
  expect(unitRuntime).toBe(process.execPath);
  expect(path.dirname(unitEntry!)).toBe(c.stateDir);
  expect(path.dirname(unitConfig!)).toBe(c.stateDir);
  const timerUnit = fs.readFileSync(path.join(manager.sched.unitDir, fs.readdirSync(manager.sched.unitDir).find(n => n.endsWith(".timer"))!), "utf8");
  expect(timerUnit).toContain("WantedBy=timers.target");
  expect(timerUnit).toContain("OnStartupSec=");

  fs.rmSync(checkout, { recursive: true, force: true });
  manager.reboot();
  expect(manager.active()).toBeFalse();
  expect(manager.enabled()).toBeTrue();
  // The timer's own command, with the checkout gone: it starts and reaches the provider credential.
  const started = spawnSync(unitRuntime!, [unitEntry!, "sweep", unitConfig!], { encoding: "utf8", timeout: 20_000 });
  expect(started.status).toBe(75);
  expect(started.stderr).not.toContain("Cannot find module");
  expect(started.stderr).toContain("ENOENT");
  // Its reconciliation, in process, deletes the idle server and retires the timer.
  const installed = await import(unitEntry!) as typeof import("./hetzner");
  expect(await installed.sweepMain(["sweep", unitConfig!], () => {}, (s, report) => ({
    request, now: () => start + 1_800_000, report, timer: enable => schedule(s, enable, manager.sched),
  }))).toBe(0);
  expect(state.servers).toHaveLength(0);
  expect(manager.active() || manager.enabled()).toBeFalse();
  expect(fs.readdirSync(c.stateDir).filter(name => /^\d+/.test(name))).toEqual([]);
});

test.if(linux)("arming repairs a missing or stale unit and a disabled timer, and retiring one that is gone is quiet", () => {
  const { c } = fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-sched-"));
  roots.push(root);
  const manager = fakeManager(root);
  schedule(c, false, manager.sched);
  schedule(c, true, manager.sched);
  expect(manager.calls().filter(call => call.includes("daemon-reload"))).toHaveLength(1);
  schedule(c, true, manager.sched);
  expect(manager.calls().filter(call => call.includes("daemon-reload"))).toHaveLength(1);
  manager.reboot();
  schedule(c, true, manager.sched);
  expect(manager.active()).toBeTrue();
  const service = fs.readdirSync(manager.sched.unitDir).find(n => n.endsWith(".service"))!;
  fs.writeFileSync(path.join(manager.sched.unitDir, service), "[Service]\nExecStart=/nonexistent\n");
  schedule(c, true, manager.sched);
  expect(unitCommand(manager.sched, service)[0]).toBe(process.execPath);
  expect(install(c, manager.sched).changed).toBeFalse();
  schedule(c, false, manager.sched);
  expect(manager.active() || manager.enabled()).toBeFalse();
  expect(() => schedule({ ...c, stateDir: "relative" }, true, manager.sched)).toThrow();
});

// ------------------------------------------------------------ the recorded output

test("the worker's name and addresses are removed from both streams wherever a chunk ends", () => {
  const hidden = { names: ["gate-0123456789abcdef"], v4: ["203.0.113.9"], v6: ["2001:db8:1:2"] };
  const samples = [
    "ok host gate-0123456789abcdef up\nlink 203.0.113.9/32 up\ninet6 2001:db8:1:2::1 scope\n",
    "HOST GATE-0123456789ABCDEF\nend at 203.0.113.9",
  ];
  const secrets = ["gate-0123456789abcdef", "203.0.113.9", "2001:db8:1:2"];
  for (const sample of samples) {
    const bytes = Buffer.from(sample);
    for (let first = 0; first <= bytes.length; first++) for (let second = first; second <= bytes.length; second++) {
      const scrubber = new Scrubber(hidden);
      const out = Buffer.concat([scrubber.push(bytes.subarray(0, first)), scrubber.push(bytes.subarray(first, second)), scrubber.push(bytes.subarray(second)), scrubber.end()]).toString();
      for (const secret of secrets) expect(out.toLowerCase()).not.toContain(secret);
    }
  }
  const scrubber = new Scrubber(hidden);
  const text = "FAIL scripts/a.test.ts (1.2s) 198.51.100.7:80 gate-other\n\u0000ÿ binary\n";
  expect(Buffer.concat([scrubber.push(Buffer.from(text, "latin1")), scrubber.end()]).toString("latin1")).toBe(text);
  // An address that merely contains the digits of another one is left alone.
  const other = new Scrubber(hidden);
  expect(Buffer.concat([other.push(Buffer.from("1203.0.113.99 ")), other.end()]).toString()).toBe("1203.0.113.99 ");
  expect(new Scrubber({ names: [], v4: [], v6: [] }).push(Buffer.from("gate"))).toEqual(Buffer.from("gate"));
});

// ------------------------------------------------------------ the upload

test("a cloud upload archive carries only fixed numeric ownership", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-pack-"));
  roots.push(dir);
  for (const name of ["manifest.json", "run.bundle", "serve.ts"]) fs.writeFileSync(path.join(dir, name), name);
  const archive = packUpload(dir, true);
  expect(archive.status).toBe(0);
  const data = archive.stdout as Buffer;
  let seen = 0;
  for (let offset = 0; data[offset] !== 0 && offset < data.length; offset += 512 + Math.ceil(parseInt(data.subarray(offset + 124, offset + 135).toString(), 8) / 512) * 512) {
    const field = (from: number, length: number) => data.subarray(offset + from, offset + from + length).toString("latin1").replace(/\0/g, "").trim();
    expect(Number(field(108, 7))).toBe(0);
    expect(Number(field(116, 7))).toBe(0);
    expect(field(265, 32)).toBe("");
    expect(field(297, 32)).toBe("");
    seen++;
  }
  expect(seen).toBe(3);
});

// ------------------------------------------------------------ below the thresholds

test("housekeeping below the thresholds reports once and never waits long or throws", async () => {
  const lines: string[] = [];
  expect(await tidy(async () => {}, line => lines.push(line))).toBeTrue();
  expect(await tidy(async () => { throw new Error("missing cloud credential"); }, line => lines.push(line))).toBeFalse();
  const started = Date.now();
  expect(await tidy(() => new Promise(() => {}), line => lines.push(line), 50)).toBeFalse();
  expect(Date.now() - started).toBeLessThan(2000);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain("missing cloud credential");
  expect(lines[0]).toContain("retries");
  expect(lines[1]).toContain("did not finish");
});

test.if(linux)("without a usable credential a command below both thresholds still runs here, once, and creates nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-client-"));
  roots.push(dir);
  const { c } = fixture();
  const settings: Settings = { ...valid(c), stateDir: path.join(dir, "state"), identityFile: path.join(dir, "id"),
    tokenFile: path.join(dir, "missing"), lockFile: path.join(dir, "heavy"), loadAbove: 1e9, waitersAbove: 1e9 };
  const config = path.join(dir, "gate-runner.json"), decision = path.join(dir, "decision");
  fs.writeFileSync(config, JSON.stringify({ hetzner: settings }));
  const root = path.resolve(import.meta.dir, "..", "..");
  const run = spawnSync(process.execPath, [path.join(import.meta.dir, "client.ts"), "bun", "test", "scripts/gate-runner/client.test.ts"], {
    cwd: root, encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH, HOME: path.join(dir, "home"), TMPDIR: dir, LLV_STATE_DIR: path.join(dir, "state"), LLV_GATE_RUNNER_CONFIG: config,
      LLV_GATE_RUNNER_CACHE: path.join(dir, "cache"), LLV_GATE_RUNNER_DECISION: decision } as unknown as NodeJS.ProcessEnv,
  });
  expect(run.status, run.stderr).toBe(0);
  expect(fs.readFileSync(decision, "utf8")).toBe("here\n");
  expect(run.stderr).toContain("idle cleanup of the cloud runner was not confirmed");
  expect(run.stderr).not.toContain("no verdict");
  expect(fs.existsSync(path.join(settings.stateDir, "sweeper.ts"))).toBeFalse();
});

// ------------------------------------------------------------ the browser

/** A runner account home whose `bun x playwright-core ... install chromium` runs `fetch`. */
function browserHome(fetch: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "runner-browser-"));
  roots.push(home);
  fs.mkdirSync(path.join(home, ".bun", "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, ".bun", "bin", "bun"), `#!/bin/bash\necho "$*" >> "${home}/bun.calls"\n${fetch}\n`, { mode: 0o755 });
  // A stale older revision whose browser cannot launch must not be the one checked.
  const stale = path.join(home, ".cache", "ms-playwright", "chromium-900", "chrome-linux64");
  fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, "chrome"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  return home;
}
const fetchChromium = (exit: number) => `d="$PLAYWRIGHT_BROWSERS_PATH/chromium-1200/chrome-linux64"; mkdir -p "$d"; printf '#!/bin/sh\\nexit ${exit}\\n' > "$d/chrome"; chmod +x "$d/chrome"`;
const runScript = (home: string, script: string) => spawnSync("bash", ["-c", script], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", timeout: 30_000 });

test.if(linux)("a driver is accepted only after the matching Chromium is fetched into a fresh cache and launches", () => {
  const home = browserHome(fetchChromium(0));
  expect(runScript(home, browserScript("1.62.1")).status).toBe(0);
  expect(fs.readFileSync(path.join(home, "bun.calls"), "utf8")).toContain("x playwright-core@1.62.1 install chromium");
  expect(runScript(browserHome(fetchChromium(3)), browserScript("1.62.1")).status).not.toBe(0);
  expect(runScript(browserHome("exit 1"), browserScript("1.62.1")).status).not.toBe(0);
  expect(() => browserScript("1.62.1; true")).toThrow("invalid playwright-core pin");
  expect(() => cloudInit(fixture().c, "2.3.4", "1.62.1; true")).toThrow("invalid playwright-core pin");
});
