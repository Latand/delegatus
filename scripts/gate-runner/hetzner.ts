// The cloud controller owns a single runner for one machine. Only this process
// reads the provider credential. SSH and the timer receive no provider secrets.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { isIPv4 } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface Settings {
  api: string;
  tokenFile: string;
  identityFile: string;
  sshKey: number;
  repository: string;
  bunPackage: string;
  serverType: string;
  location: string;
  label: string;
  lockFile: string;
  stateDir: string;
  loadAbove: number;
  waitersAbove: number;
  idleSeconds: number;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
// Pin the public Cloud API v1 origin and path even for a caller-supplied config.
const API_DIGEST = "3090471afb567e9df9bfa549a8f1890400bc1660b53f2f4d3e6b33195b9e5811";
const publicUrl = (value: string) => /^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9_./@-]+$/.test(value);

export function settings(value: unknown): Settings {
  const c = value as Settings;
  if (!c || typeof c.api !== "string" || digest(c.api) !== API_DIGEST ||
      ![c.tokenFile, c.lockFile, c.identityFile, c.stateDir].every(p => typeof p === "string" && path.isAbsolute(p) && !/[\s%"\\]/.test(p)) ||
      ![c.location, c.serverType].every(s => typeof s === "string" && /^[a-z0-9-]+$/.test(s)) ||
      typeof c.label !== "string" || !/^[a-z0-9-]+=[a-z0-9-]+$/.test(c.label) ||
      !Number.isSafeInteger(c.sshKey) || c.sshKey <= 0 ||
      !publicUrl(c.repository) || typeof c.bunPackage !== "string" || !c.bunPackage.includes("{version}") ||
      !publicUrl(c.bunPackage.replace("{version}", "1")) ||
      !Number.isFinite(c.loadAbove) || c.loadAbove < 0 ||
      !Number.isSafeInteger(c.waitersAbove) || c.waitersAbove < 0 ||
      !Number.isSafeInteger(c.idleSeconds) || c.idleSeconds <= 0) throw new Error("invalid cloud runner settings");
  return c;
}

/** Linux lists blocked requests under the lock holder. A device and inode
 * match counts hard links and excludes identically numbered inodes elsewhere. */
export function waiters(locks: string, dev: number, ino: bigint): number {
  const major = ((dev >>> 8) & 0xfff) + Math.floor(dev / 2 ** 44) * 4096;
  const minor = (dev & 255) + ((Math.floor(dev / 2 ** 20) & 0xfffff) * 256);
  const pids = new Set<string>();
  for (const line of locks.split("\n")) {
    const m = /^\d+:\s+->\s+FLOCK\s+\S+\s+\S+\s+(\d+)\s+([\da-f]+):([\da-f]+):(\d+)\s/i.exec(line);
    if (m && parseInt(m[2], 16) === major && parseInt(m[3], 16) === minor && BigInt(m[4]) === ino) pids.add(m[1]);
  }
  return pids.size;
}

export function overloaded(c: Settings, load = os.loadavg()[0], count = () => {
  const lock = fs.statSync(c.lockFile, { bigint: true, throwIfNoEntry: false });
  return lock ? waiters(fs.readFileSync("/proc/locks", "utf8"), Number(lock.dev), lock.ino) : 0;
}): boolean {
  return load > c.loadAbove || count() > c.waitersAbove;
}

export interface Server {
  id: number;
  created: string;
  server_type: { name: string };
  location: { name: string };
  labels: Record<string, string>;
  public_net: { ipv4: { ip: string } | null };
}
interface Answer {
  servers?: Server[];
  meta?: { pagination: { next_page: number | null } };
  server?: Server;
  error?: { code: string; message: string };
}
export type Request = (method: "GET" | "POST" | "DELETE", resource: string, body?: object) => Promise<Answer>;

export function api(c: Settings, send: (url: string, init: RequestInit) => Promise<Response> = fetch): Request {
  if (digest(c.api) !== API_DIGEST || process.env.BUN_CONFIG_VERBOSE_FETCH) throw new Error("unsafe cloud API configuration");
  const source = fs.readFileSync(c.tokenFile, "utf8");
  const credential = /^(?:export\s+)?HCLOUD_TOKEN=['"]?([a-zA-Z0-9_-]+)['"]?\s*$/m.exec(source)?.[1];
  if (!credential) throw new Error("missing cloud credential");
  return async (method, resource, body) => {
    let response: Response, answer: Answer;
    try {
      response = await send(c.api + resource, {
        method, redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { Authorization: "Bearer " + credential, "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      });
      answer = await response.json() as Answer;
    } catch { throw new Error(`cloud ${method} response unavailable`); }
    if (!response.ok) {
      const error = answer?.error;
      const reason = error ? `${error.code}: ${error.message}`.replaceAll(credential, "[redacted]") : "request refused";
      throw new Error(`cloud ${method} HTTP ${response.status} ${reason.slice(0, 400)}`);
    }
    return answer;
  };
}

export function cloudInit(c: Settings, version: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("invalid Bun pin");
  const pub = fs.readFileSync(c.identityFile + ".pub", "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
  if (!/^ssh-(ed25519|rsa) [A-Za-z0-9+/]+=*$/.test(pub)) throw new Error("invalid runner public key");
  const setup = [
    "set -euo pipefail", "mkdir -p ~/.bun/bin ~/runs ~/mirror",
    `curl --fail --silent --show-error --retry 3 '${c.bunPackage.replace("{version}", version)}' | tar xz -C ~/.bun/bin --strip-components=2 package/bin/bun`,
    "ln -s bun ~/.bun/bin/bunx",
    `test "$(~/.bun/bin/bun --version)" = '${version}'`,
    `git clone --quiet --bare --single-branch --branch main --no-tags '${c.repository}' ~/mirror/delegatus.git`,
    "echo LLV_GATE_SLOTS=1 > ~/.gate-runner.env", "touch ~/.ready",
  ].join("\n");
  return "#cloud-config\n" + JSON.stringify({
    users: [{ name: "gate", shell: "/bin/bash", lock_passwd: true, ssh_authorized_keys: [pub] }],
    ssh_pwauth: false, disable_root: true,
    package_update: true, packages: ["git", "python3", "curl", "ca-certificates", "dbus-user-session", "nodejs"],
    runcmd: [["loginctl", "enable-linger", "gate"], ["runuser", "-u", "gate", "--", "bash", "-c", setup]],
  });
}

export interface Connection { host: string; options: string[] }
export function connection(c: Settings, server: Server): Connection {
  const host = server.public_net.ipv4?.ip;
  if (!host || !isIPv4(host)) throw new Error("runner address unavailable");
  return { host, options: [
    "-F", "/dev/null", "-l", "gate", "-i", c.identityFile, "-o", "IdentitiesOnly=yes",
    "-o", "ForwardAgent=no", "-o", "StrictHostKeyChecking=accept-new",
    "-o", "GlobalKnownHostsFile=/dev/null", "-o", "UserKnownHostsFile=" + hosts(c, server),
  ] };
}

const stamp = (c: Settings, server: Server) => path.join(c.stateDir, String(server.id));
const hosts = (c: Settings, server: Server) => stamp(c, server) + ".known_hosts";
const selector = (c: Settings) => "/servers?label_selector=" + encodeURIComponent(c.label);
const timer = (c: Settings) => "delegatus-runner-" + digest(c.label).slice(0, 16);

function verify(c: Settings, server: Server) {
  const [key, value] = c.label.split("=");
  if (!server || !Number.isSafeInteger(server.id) || server.id <= 0 || !Number.isFinite(Date.parse(server.created)) ||
      server.labels?.[key] !== value || server.location?.name !== c.location || server.server_type?.name !== c.serverType)
    throw new Error("labelled server does not match the runner settings");
  return server;
}

export async function listRunner(c: Settings, request: Request): Promise<Server | undefined> {
  const { servers, meta } = await request("GET", selector(c));
  if (!Array.isArray(servers) || servers.length > 1 || meta?.pagination?.next_page !== null)
    throw new Error("cannot establish a single labelled runner");
  return servers.length ? verify(c, servers[0]) : undefined;
}

// The descriptor stays open in the controller. flock(1) locks its inherited
// open file description, so a crash releases the claim without a stale PID.
export async function locked<T>(c: Settings, wait: boolean, work: () => Promise<T>): Promise<T | undefined> {
  fs.mkdirSync(c.stateDir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.join(c.stateDir, "runner.lock"), "a", 0o600);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn("flock", [wait ? "-w3600" : "-n", "0"], { stdio: [fd, "ignore", "inherit"] });
      child.once("error", reject);
      child.once("exit", resolve);
    });
    if (code === 1 && !wait) return undefined;
    if (code !== 0) throw new Error("runner queue admission failed");
    return await work();
  } finally { fs.closeSync(fd); }
}

export function schedule(c: Settings, file: string, entry: string, enable: boolean) {
  const name = timer(c);
  const control = (...args: string[]) => spawnSync("systemctl", ["--user", ...args, name + ".timer"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  if (!enable) {
    if (control("is-active", "--quiet") && !control("stop")) throw new Error("could not retire idle timer");
    return;
  }
  if (control("is-active", "--quiet")) return;
  const result = spawnSync("systemd-run", ["--user", "--quiet", "--collect", "--unit=" + name,
    "--on-active=1min", "--on-unit-active=1min", "--timer-property=AccuracySec=1s",
    process.execPath, entry, "--hetzner-sweep", path.resolve(file)], { stdio: "ignore", timeout: 10_000 });
  if (result.status !== 0) throw new Error("could not arm independent runner idle timer");
}

export interface Controller {
  request: Request;
  timer: (enable: boolean) => void;
  now: () => number;
  report: (line: string) => void;
}
export interface Job {
  init: () => string;
  run: (server: Server) => Promise<number>;
}

async function remove(c: Settings, server: Server, control: Controller) {
  const { request, report } = control;
  await request("DELETE", "/servers/" + server.id);
  for (let attempt = 0; attempt < 30; attempt++) {
    if (!await listRunner(c, request)) {
      report("deleted " + new Date(control.now()).toISOString());
      fs.rmSync(hosts(c, server), { force: true });
      fs.rmSync(stamp(c, server), { force: true });
      return;
    }
    await delay(2000);
  }
  throw new Error("runner deletion unconfirmed");
}

/** Invoked on startup, at each timer tick and by explicit teardown. Neither
 * a failed list nor an ambiguous POST can fall through to a second create. */
export async function reconcile(c: Settings, control: Controller, action: Job | "sweep" | "delete"): Promise<number> {
  const { request, timer, now, report } = control;
  const code = await locked(c, action !== "sweep", async () => {
    let server = await listRunner(c, request);
    if (server) {
      const last = fs.statSync(stamp(c, server), { throwIfNoEntry: false })?.mtimeMs ?? Date.parse(server.created);
      if (action === "delete" || now() - last >= c.idleSeconds * 1000) {
        await remove(c, server, control);
        server = undefined;
      }
    }
    if (typeof action === "string") {
      timer(!!server);
      return 0;
    }
    if (!server) {
      const userData = action.init();
      const [key, value] = c.label.split("=");
      timer(true);
      // A stable provider-unique name also fences simultaneous controllers
      // between the final list and POST, including after a lost POST reply.
      server = await listRunner(c, request);
      if (!server) {
        const created = await request("POST", "/servers", {
          name: "gate-" + digest(c.label).slice(0, 16), server_type: c.serverType, location: c.location,
          image: "ubuntu-24.04", labels: { [key]: value }, ssh_keys: [c.sshKey], user_data: userData,
        });
        server = verify(c, created.server!);
        report("created " + server.created);
      }
    } else timer(true);
    const file = stamp(c, server);
    const touch = () => {
      const time = new Date(now());
      fs.closeSync(fs.openSync(file, "a", 0o600));
      fs.utimesSync(file, time, time);
    };
    touch();
    const heartbeat = setInterval(touch, 30_000);
    try { return await action.run(server); }
    finally { clearInterval(heartbeat); touch(); }
  });
  return code ?? 0;
}
