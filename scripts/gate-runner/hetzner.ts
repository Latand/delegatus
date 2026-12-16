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
  name?: string;
  created: string;
  server_type: { name: string };
  location: { name: string };
  labels: Record<string, string>;
  public_net: { ipv4: { ip: string } | null; ipv6?: { ip: string } | null };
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

export function cloudInit(c: Settings, version: string, playwright?: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("invalid Bun pin");
  if (playwright !== undefined && !/^\d+\.\d+\.\d+$/.test(playwright)) throw new Error("invalid playwright-core pin");
  const pub = fs.readFileSync(c.identityFile + ".pub", "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
  if (!/^ssh-(ed25519|rsa) [A-Za-z0-9+/]+=*$/.test(pub)) throw new Error("invalid runner public key");
  const setup = [
    "set -euo pipefail", "mkdir -p ~/.bun/bin ~/runs ~/mirror",
    `curl --fail --silent --show-error --retry 3 '${c.bunPackage.replace("{version}", version)}' | tar xz -C ~/.bun/bin --strip-components=2 package/bin/bun`,
    "ln -s bun ~/.bun/bin/bunx",
    `test "$(~/.bun/bin/bun --version)" = '${version}'`,
    `git clone --quiet --bare --single-branch --branch main --no-tags '${c.repository}' ~/mirror/delegatus.git`,
    "echo LLV_GATE_SLOTS=1 > ~/.gate-runner.env",
  ].join("\n");
  // The browser's system libraries need the administrator; the browser itself
  // is fetched and launched as the runner account when a driver arrives. The
  // machine is marked ready only after every step succeeded.
  const steps = ["home=$(getent passwd gate | cut -d: -f6)", 'runuser -u gate -- bash -c "$SETUP"'];
  if (playwright) steps.push(`PLAYWRIGHT_BROWSERS_PATH="$home/.cache/ms-playwright" "$home/.bun/bin/bun" x playwright-core@${playwright} install-deps chromium`);
  steps.push('runuser -u gate -- touch "$home/.ready"');
  return "#cloud-config\n" + JSON.stringify({
    users: [{ name: "gate", shell: "/bin/bash", lock_passwd: true, ssh_authorized_keys: [pub] }],
    ssh_pwauth: false, disable_root: true,
    package_update: true, packages: ["git", "python3", "curl", "ca-certificates", "dbus-user-session", "nodejs"],
    runcmd: [["loginctl", "enable-linger", "gate"], ["env", "SETUP=" + setup, "bash", "-ec", steps.join("\n")]],
  });
}

/** What the worker calls itself. Output that reaches a recorded log never
 * carries these: its host name, its public addresses and its provider names. */
export interface Hidden { names: string[]; v4: string[]; v6: string[] }
export const runnerName = (c: Settings) => "gate-" + digest(c.label).slice(0, 16);
export function hiddenIdentifiers(c: Settings, server: Server): Hidden {
  const v6 = server.public_net.ipv6?.ip?.split("/")[0]?.replace(/::?[0-9a-f]*$/i, "");
  return {
    names: [...new Set([runnerName(c), server.name].filter((n): n is string => !!n))],
    v4: [server.public_net.ipv4?.ip].filter((n): n is string => !!n),
    v6: v6 ? [v6] : [],
  };
}

export interface Connection { host: string; options: string[]; hidden: Hidden }
export function connection(c: Settings, server: Server): Connection {
  const host = server.public_net.ipv4?.ip;
  if (!host || !isIPv4(host)) throw new Error("runner address unavailable");
  return { host, hidden: hiddenIdentifiers(c, server), options: [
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

const WORKER = "<worker>";
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Replaces the worker's identifiers in a byte stream, also when one is split
 * across chunks. Bytes pass through unchanged (latin1 round trip) otherwise;
 * a suffix that could still become an identifier waits for the next chunk or
 * for `end()`. One instance serves one stream. */
export class Scrubber {
  private tail = "";
  private readonly pattern: RegExp | null;
  private readonly starts: string[];
  constructor(hidden: Hidden) {
    const parts = [
      ...hidden.names.map(escape),
      ...hidden.v4.map(ip => `(?<![0-9.])${escape(ip)}(?![0-9])`),
      ...hidden.v6.map(prefix => `${escape(prefix)}[0-9a-f:]*`),
    ];
    this.pattern = parts.length ? new RegExp(parts.join("|"), "gi") : null;
    this.starts = [...hidden.names, ...hidden.v4, ...hidden.v6].map(s => s.toLowerCase());
  }
  private flush(text: string, final: boolean): Buffer {
    if (!this.pattern) return Buffer.from(text, "latin1");
    const matches = [...text.matchAll(this.pattern)].filter(m => m[0].length > 0);
    let cut = text.length;
    if (!final) {
      const last = matches.at(-1);
      if (last && last.index! + last[0].length === text.length) cut = last.index!;
      else {
        const longest = Math.max(...this.starts.map(s => s.length));
        for (let size = Math.min(longest - 1, text.length); size > 0; size--) {
          const suffix = text.slice(text.length - size).toLowerCase();
          if (this.starts.some(s => s.startsWith(suffix))) { cut = text.length - size; break; }
        }
      }
      for (const m of matches) if (m.index! < cut && m.index! + m[0].length > cut) cut = m.index!;
    }
    this.tail = text.slice(cut);
    return Buffer.from(text.slice(0, cut).replace(this.pattern, WORKER), "latin1");
  }
  push(chunk: Buffer): Buffer { return this.flush(this.tail + chunk.toString("latin1"), false); }
  end(): Buffer { return this.flush(this.tail, true); }
}

// ---------------------------------------------------------------- idle timer

/** Where the independent idle timer lives. The defaults are the account's own
 * systemd user manager, never a sandboxed XDG directory. */
export interface Scheduler { unitDir: string; systemctl: string; runtime: string }
export const defaultScheduler = (): Scheduler => ({
  unitDir: path.join(os.userInfo().homedir, ".config", "systemd", "user"),
  systemctl: "systemctl", runtime: process.execPath,
});

function put(file: string, content: string): boolean {
  try { if (fs.readFileSync(file, "utf8") === content) return false; } catch { /* absent */ }
  const next = `${file}.${process.pid}.next`;
  fs.writeFileSync(next, content, { mode: 0o600 });
  fs.renameSync(next, file);
  return true;
}

/** The timer must outlive the checkout that armed it and the process that
 * created the server. It runs a private copy of this file (it imports only
 * built-ins) with a private copy of the settings, both beside the runner's
 * other state, so removing a worktree or moving the machine file breaks nothing.
 * The unit files are persistent: `enable` brings the timer back after a reboot,
 * and OnStartupSec makes its first pass the startup reconciliation. */
export function install(c: Settings, sched: Scheduler, source = import.meta.path) {
  const entry = path.join(c.stateDir, "sweeper.ts");
  const config = path.join(c.stateDir, "sweeper.json");
  for (const value of [sched.runtime, sched.unitDir, entry, config])
    if (!path.isAbsolute(value) || /[\s%"\\$]/.test(value)) throw new Error("unsafe idle timer path");
  fs.mkdirSync(c.stateDir, { recursive: true, mode: 0o700 });
  put(entry, fs.readFileSync(source, "utf8"));
  put(config, JSON.stringify({ hetzner: c }));
  const name = timer(c);
  fs.mkdirSync(sched.unitDir, { recursive: true });
  const changed = [
    put(path.join(sched.unitDir, name + ".service"),
      `[Unit]\nDescription=Idle sweep for the on-demand gate runner\n\n[Service]\nType=oneshot\nExecStart="${sched.runtime}" "${entry}" sweep "${config}"\n`),
    put(path.join(sched.unitDir, name + ".timer"),
      `[Unit]\nDescription=Minutely idle sweep for the on-demand gate runner\n\n[Timer]\nOnStartupSec=1min\nOnActiveSec=1min\nOnUnitActiveSec=1min\nAccuracySec=1s\n\n[Install]\nWantedBy=timers.target\n`),
  ].includes(true);
  return { name, changed };
}

export function schedule(c: Settings, enable: boolean, sched: Scheduler = defaultScheduler()) {
  const name = timer(c);
  const control = (...args: string[]) => spawnSync(sched.systemctl, ["--user", ...args], { stdio: "ignore", timeout: 15_000 }).status === 0;
  if (!enable) {
    const live = control("is-active", "--quiet", name + ".timer") || control("is-enabled", "--quiet", name + ".timer");
    if (live && !control("disable", "--now", name + ".timer")) throw new Error("could not retire idle timer");
    return;
  }
  const { changed } = install(c, sched);
  if (changed && !control("daemon-reload")) throw new Error("could not load the independent runner idle timer");
  if (!control("is-active", "--quiet", name + ".timer") || !control("is-enabled", "--quiet", name + ".timer")) {
    // Without lingering, a user manager exits at logout and the timer with it.
    spawnSync("loginctl", ["enable-linger"], { stdio: "ignore", timeout: 10_000 });
    if (!control("enable", "--now", name + ".timer")) throw new Error("could not arm independent runner idle timer");
  }
}

export interface Controller {
  request: Request;
  timer: (enable: boolean) => void;
  now: () => number;
  report: (line: string) => void;
}
/** The command has started: from here on the machine counts as busy. */
export interface Activity { begin: () => void }
export interface Job {
  init: () => string;
  run: (server: Server, activity: Activity) => Promise<number>;
}

export const controllerFor = (c: Settings, report: (line: string) => void): Controller =>
  ({ request: api(c), now: Date.now, timer: enable => schedule(c, enable), report });

/** Server ids name files here, and only servers this runner created. Called
 * only after a complete list proved that no labelled server exists. */
function purge(c: Settings) {
  for (const name of fs.readdirSync(c.stateDir)) if (/^\d+(\.known_hosts)?$/.test(name)) fs.rmSync(path.join(c.stateDir, name), { force: true });
}

async function remove(c: Settings, server: Server, control: Controller) {
  const { request, report } = control;
  await request("DELETE", "/servers/" + server.id);
  for (let attempt = 0; attempt < 30; attempt++) {
    if (!await listRunner(c, request)) {
      report("deleted " + new Date(control.now()).toISOString());
      purge(c);
      return;
    }
    await delay(2000);
  }
  throw new Error("runner deletion unconfirmed");
}

/** Invoked on startup, at each timer tick and by explicit teardown. Neither
 * a failed list nor an ambiguous POST can fall through to a second create.
 * Idle time counts from the server's creation or from the last moment a
 * command ran on it; preparing a run that never starts renews nothing. */
export async function reconcile(c: Settings, control: Controller, action: Job | "sweep" | "delete"): Promise<number> {
  const { request, timer, now, report } = control;
  const code = await locked(c, action !== "sweep", async () => {
    let server = await listRunner(c, request);
    if (!server) purge(c);
    else {
      const used = fs.statSync(stamp(c, server), { throwIfNoEntry: false })?.mtimeMs ?? 0;
      const last = Math.max(used, Date.parse(server.created));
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
          name: runnerName(c), server_type: c.serverType, location: c.location,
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
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const activity: Activity = { begin: () => { if (!heartbeat) { touch(); heartbeat = setInterval(touch, 30_000); } } };
    try { return await action.run(server, activity); }
    finally { if (heartbeat) { clearInterval(heartbeat); touch(); } }
  });
  return code ?? 0;
}

/** `sweep` and `delete` against the settings file; the timer and the client's
 * manual commands both end here. */
export async function sweepMain(argv: string[], report = (line: string) => console.error("gate-runner: " + line), make: (c: Settings, report: (line: string) => void) => Controller = controllerFor): Promise<number> {
  const [verb, file] = argv;
  if ((verb !== "sweep" && verb !== "delete") || !file) throw new Error("usage: sweep|delete SETTINGS");
  const c = settings(JSON.parse(fs.readFileSync(file, "utf8")).hetzner);
  return reconcile(c, make(c, report), verb);
}

/** Housekeeping below the thresholds must never decide where a command runs:
 * a refused credential or a hung provider is reported once, bounded in time,
 * and the independent timer retries. Never throws. */
export async function tidy(sweep: () => Promise<unknown>, report: (line: string) => void, limitMs = 5000): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([sweep(), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("did not finish within " + limitMs / 1000 + " s")), limitMs); })]);
    return true;
  } catch (error) {
    report("idle cleanup of the cloud runner was not confirmed (" + (error as Error).message.slice(0, 200) + "); the idle timer retries it");
    return false;
  } finally { clearTimeout(timeout); }
}

/** Runs as the runner account before a browser driver is dispatched: fetches
 * the Chromium revision the shipped tree's pinned playwright-core names, then
 * launches the newest installed one the way the run will, so a worker without
 * a working browser refuses the driver instead of failing inside it. */
export function browserScript(playwright: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(playwright)) throw new Error("invalid playwright-core pin");
  return [
    "set -eu", 'export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright"',
    `~/.bun/bin/bun x playwright-core@${playwright} install chromium >&2`,
    'cd "$PLAYWRIGHT_BROWSERS_PATH"',
    'chrome="$PWD/$(ls -d chromium-[0-9]* | sort -t- -k2 -n | tail -n 1)/chrome-linux64/chrome"',
    'scratch=$(mktemp -d)', 'trap \'rm -rf "$scratch"\' EXIT',
    'TMPDIR="$scratch" timeout 60 "$chrome" --headless --no-sandbox --disable-gpu --dump-dom about:blank >/dev/null 2>&1',
  ].join("\n");
}

if (import.meta.main) {
  try { process.exit(await sweepMain(process.argv.slice(2))); }
  catch (error) { console.error("gate-runner: " + (error as Error).message); process.exit(75); }
}
