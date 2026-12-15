import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloudVersion, parseControl, remoteEnvironment, resolveTarget, ship } from "./client";
import { git } from "./harness.fixture";
import { api, cloudInit, locked, overloaded, reconcile, waiters, type Controller, type Job, type Server, type Settings } from "./hetzner";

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
  const job: Job = { init: () => "setup", run: async () => { events.push("run"); return 17; } };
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
  await reconcile(c, control, { ...job, run: async () => {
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
  fs.writeFileSync(hosts, "");
  await reconcile(c, control, { ...job, run: async () => { state.now += 900_000; return 0; } });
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
    }, { run: async () => process.exit(42) });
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
