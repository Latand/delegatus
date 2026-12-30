// Runs one heavy command from scripts/gate-slot.sh on the gate runner over SSH
// (docs/design/remote-gate-runner.md §8). The wrapper starts this client for a
// top-level call when a runner is configured; the client either runs the
// command remotely and exits with its verdict, or writes "here" to the
// wrapper's decision file and exits, after which the wrapper admits and runs
// the command on this machine exactly as before.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { configuredGateLockDirectory, machineHome } from "../../src/lib/runtime/cpuAdmission";
import { cpuWaitWriter } from "../../src/lib/runtime/cpuWaitReporter";
import { installedPrivacyAdmission, PRIVACY_SLOT_UNAVAILABLE, SCAN_ADMISSION_MS } from "../../src/lib/git/publicationCheckReceipt";
import { bounds, callers, describe, expired, type Bound } from "./callers";
import { envClass } from "./env-classes";
import { LOAD_PROBE, localAdmission, parseLoad, saturationReason } from "./load";

/** Any environment, process.env included; the project's ProcessEnv type requires NODE_ENV. */
export type Env = Record<string, string | undefined>;
const asProcessEnv = (env: Env) => env as NodeJS.ProcessEnv;

export const HEALTH_TTL_MS = 60_000;
export const UNHEALTHY_MS = 30 * 60_000;
const MIN_FREE_KB = 10 * 1024 * 1024;
const MAX_RETURN_BYTES = 512 * 1024 * 1024;
/** Tests lower the bound on returned outputs; nothing else sets it. */
const returnLimit = (env: Env) => Math.min(MAX_RETURN_BYTES, Number(env.LLV_GATE_RUNNER_RETURN_LIMIT) || MAX_RETURN_BYTES);
const DECISION_LINES = 10_000;
const PRIVACY_ENTRIES = 256;

// ---------------------------------------------------------------- configuration

/** The passwd home: agents and their test commands change HOME and
 * XDG_CONFIG_HOME, and Bun's os.userInfo() follows HOME. */
export function configFile(env: Env): string {
  return env.LLV_GATE_RUNNER_CONFIG || path.join(machineHome(), ".config", "delegatus", "gate-runner.json");
}

export type Target = { alias: string } | { off: string } | null;
/** LLV_GATE_RUNNER, then LLV_GATE_RUNNER_CONFIG, then the passwd-home file. */
export function resolveTarget(env: Env): Target {
  const value = env.LLV_GATE_RUNNER?.trim();
  if (value === "off") return { off: "LLV_GATE_RUNNER=off" };
  if (value) return validAlias(value) ? { alias: value } : { off: `LLV_GATE_RUNNER is not an SSH alias: ${value.slice(0, 40)}` };
  const file = configFile(env);
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { return null; }
  try {
    const alias = (JSON.parse(text) as { ssh?: unknown }).ssh;
    if (typeof alias === "string" && validAlias(alias)) return { alias };
  } catch { /* malformed below */ }
  return { off: `${file} does not name an SSH alias` };
}
const validAlias = (alias: string) => /^[A-Za-z0-9][A-Za-z0-9._@-]{0,99}$/.test(alias);
/** `"remoteOnly": true` in the configuration file: a command the runner takes
 * never runs on this machine. When the runner cannot take it, the command ends
 * without a verdict (exit 75) instead of running here. */
export function remoteOnly(env: Env): boolean {
  try { return (JSON.parse(fs.readFileSync(configFile(env), "utf8")) as { remoteOnly?: unknown })?.remoteOnly === true; }
  catch { return false; }
}
/** The exit status of a command that got no verdict. */
export const NO_VERDICT_EXIT = 75;

export function cacheDirectory(env: Env): string {
  return env.LLV_GATE_RUNNER_CACHE || path.join(machineHome(), ".cache", "delegatus-gate");
}

// ---------------------------------------------------------------- eligibility

export interface ExportRecord { version: 1; checkout: string; head: string; repository: string }
export type Tree = { kind: "git"; root: string } | { kind: "export"; root: string; record: ExportRecord };
type Refusal = { reason: string };
const refused = (value: unknown): value is Refusal => typeof value === "object" && value !== null && "reason" in value;

function git(args: string[], options: { cwd?: string; env?: Env; input?: string } = {}): { ok: boolean; out: string; err: string } {
  const result = spawnSync("git", args, { cwd: options.cwd, env: asProcessEnv(options.env ?? gitEnvironment(process.env)), input: options.input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 120_000 });
  return { ok: result.status === 0, out: (result.stdout ?? "").trim(), err: (result.stderr ?? "").trim() };
}
function gitOrThrow(step: string, args: string[], options: Parameters<typeof git>[1] = {}): string {
  const result = git(args, options);
  if (!result.ok) throw new Error(`${step}: git ${args[0]} failed: ${result.err.split("\n").at(-1) ?? ""}`);
  return result.out;
}
/** Git variables a hook exports would point the capture at the pushing repository. */
function gitEnvironment(env: Env): Env {
  const clean: Env = { ...env, GIT_TERMINAL_PROMPT: "0" };
  for (const key of Object.keys(clean)) if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX|CONFIG.*|NAMESPACE|IMPLICIT_WORK_TREE|GRAFT_FILE|SHALLOW_FILE|REPLACE_REF_BASE|NO_REPLACE_OBJECTS)$/.test(key)) delete clean[key];
  return clean;
}

/** The nearest ancestor holding the wrapper and this runner, and what kind of checkout it is. */
export function findTree(cwd: string): Tree | Refusal {
  let dir: string;
  try { dir = fs.realpathSync(cwd); } catch { return { reason: "the working directory is unreadable" }; }
  for (;;) {
    if (fs.existsSync(path.join(dir, "scripts", "gate-slot.sh")) && fs.statSync(path.join(dir, "scripts", "gate-runner"), { throwIfNoEntry: false })?.isDirectory()) break;
    const parent = path.dirname(dir);
    if (parent === dir) return { reason: "not inside a checkout that has the gate runner" };
    dir = parent;
  }
  if (fs.existsSync(path.join(dir, ".git"))) {
    const top = git(["rev-parse", "--show-toplevel"], { cwd: dir });
    if (!top.ok) return { reason: "the checkout's git metadata is unreadable" };
    if (fs.realpathSync(top.out) !== dir) return { reason: "the checkout is nested in another work tree" };
    return { kind: "git", root: dir };
  }
  const recordFile = path.join(path.dirname(dir), "export.json");
  let record: ExportRecord;
  try { record = JSON.parse(fs.readFileSync(recordFile, "utf8")) as ExportRecord; }
  catch { return { reason: "a copy without git metadata or an export record" }; }
  if (record.version !== 1 || record.checkout !== dir || !/^[0-9a-f]{40,64}$/.test(record.head ?? "") || typeof record.repository !== "string") return { reason: "the export record does not describe this checkout" };
  if (!git(["--git-dir", record.repository, "cat-file", "-e", `${record.head}^{commit}`]).ok) return { reason: "the exported commit is gone from its repository" };
  return { kind: "export", root: dir, record };
}

export interface Shape { name: string; driver: boolean; exportOk: boolean }
/** The commands v1 sends (§8.1). `argv` is the command the wrapper received. */
export function shapeOf(argv: string[], tree: Tree, cwd: string): Shape | Refusal {
  const program = path.basename(argv[0] ?? "");
  const script = (index: number) => argv[index] ? path.relative(tree.root, path.resolve(cwd, argv[index]!)) : "";
  let shape: Shape | null = null;
  if (program === "bun" && script(1) === "scripts/local-gate.ts" && argv[2] === "pre-push" && argv[3] === "--admitted" && argv.length === 4) shape = { name: "pre-push", driver: false, exportOk: false };
  else if (program === "bun" && argv[1] === "test") shape = { name: "test", driver: argv.slice(2).some(arg => /\.browser\.test\.tsx$/.test(arg)), exportOk: true };
  else if (program === "bun" && argv[1] === "run" && argv[2] === "test") shape = { name: "test", driver: argv.slice(3).some(arg => /\.browser\.test\.tsx$/.test(arg)), exportOk: true };
  else if (program === "bunx" && argv[1] === "tsc") shape = { name: "tsc", driver: false, exportOk: true };
  else if (program === "bun" && script(1) === "scripts/local-gate-tests.ts") shape = { name: "local-gate-tests", driver: false, exportOk: false };
  else if (program === "bun" && script(1) === "scripts/eslint-changes.ts") shape = { name: "eslint-changes", driver: false, exportOk: false };
  // It serves the checkout's production build from the ignored .next, which
  // the shipment never carries, and keeps its captures under its own TMPDIR.
  else if (program === "bun" && script(1) === "scripts/capture-board-geometry.ts") return { reason: "the geometry driver serves this checkout's own production build, which the runner does not receive" };
  if (!shape) return { reason: "not a command shape the runner takes" };
  if (tree.kind === "export" && !shape.exportOk) return { reason: `${shape.name} reads git history, which an export lacks` };
  return shape;
}

const inside = (root: string, target: string) => {
  const relative = path.relative(root, path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};
const fromCwd = (cwd: string, target: string) => {
  const relative = path.relative(cwd, target) || ".";
  return relative.startsWith("..") ? relative : `./${relative}`;
};

/** Absolute in-tree arguments become relative ones; anything leaving the tree runs here. */
export function mapArguments(argv: string[], root: string, cwd: string): string[] | Refusal {
  const mapped = [path.basename(argv[0]!)];
  for (const arg of argv.slice(1)) {
    const option = /^(--[A-Za-z0-9-]+=)(.*)$/.exec(arg);
    const [prefix, value] = option ? [option[1]!, option[2]!] : ["", arg];
    if (path.isAbsolute(value)) {
      if (!inside(root, value)) return { reason: "an argument names a path outside the checkout" };
      mapped.push(`${prefix}${fromCwd(cwd, path.resolve(value))}`);
      continue;
    }
    if (value.split(/[\\/]/).includes("..") && !inside(root, path.resolve(cwd, value))) return { reason: "an argument names a path outside the checkout" };
    mapped.push(arg);
  }
  return mapped;
}

/** The environment a run receives and the local directories its outputs return to. */
export function remoteEnvironment(env: Env, root: string, cwd: string): { env: Record<string, string>; outputs: Record<string, string> } | Refusal {
  const sent: Record<string, string> = {}, outputs: Record<string, string> = {};
  for (const name of Object.keys(env).sort()) {
    const value = env[name];
    const kind = envClass(name);
    if (value === undefined || !kind || kind === "isolated" || kind === "never") continue;
    if (kind === "output-dir" && path.isAbsolute(value) && !inside(root, value)) { outputs[name] = path.resolve(value); continue; }
    if (path.isAbsolute(value)) {
      if (!inside(root, value)) return { reason: `${name} names a path outside the checkout` };
      sent[name] = fromCwd(cwd, path.resolve(value));
      continue;
    }
    if (kind === "input-path" && (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) || !inside(root, path.resolve(cwd, value)))) return { reason: `${name} names something outside the checkout` };
    sent[name] = value;
  }
  const conflict = outputConflict(root, outputs);
  if (conflict) return { reason: conflict };
  return { env: sent, outputs };
}

// ---------------------------------------------------------------- health

export interface Health { checkedAt: number; healthy: boolean; reason?: string; main?: string; runs?: number; unhealthyUntil?: number }
const PROBE = [
  `printf 'bun=%s\\n' "$(~/.bun/bin/bun --version 2>/dev/null)"`,
  `printf 'disk=%s\\n' "$(df -Pk ~ 2>/dev/null | awk 'NR==2{print $4}')"`,
  `systemctl --user show-environment >/dev/null 2>&1 && echo manager=ok`,
  `printf 'main=%s\\n' "$(git --git-dir ~/mirror/delegatus.git rev-parse -q --verify refs/heads/main 2>/dev/null)"`,
  `printf 'runs=%s\\n' "$(ls ~/runs 2>/dev/null | wc -l)"`,
].join("; ");

/** What a reason may carry into output, the health file and the decision log:
 * no path, account, address or URL, whatever produced the text. */
export function redact(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/\b(host(?:name)?|server|to) ([A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z0-9.-]*[A-Za-z0-9])\b/gi, "$1 <host>")
    .replace(/[^\s'"`<>()=:,;]+@[A-Za-z0-9.-]+/g, "<account>@<host>")
    .replace(/(^|[\s'"`(=:,;])~?\/[^\s'"`),;]*/g, "$1<path>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "<address>")
    .replace(/(^|[^0-9A-Za-z:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![0-9A-Za-z:])/gi, "$1<address>");
}

/** ssh's own diagnostics name the host, the account and the key: only their
 * kind is kept. */
export function sshFailure(status: number | null, stderr: string, timedOut: boolean): string {
  if (timedOut) return "ssh did not answer within 10 s";
  const text = stderr.toLowerCase();
  const kinds: [RegExp, string][] = [
    [/could not resolve hostname|name or service not known|temporary failure in name resolution|nodename nor servname/, "the runner's host name does not resolve"],
    [/host key verification failed|remote host identification has changed|no .* host key is known/, "the runner's host key is not the pinned one"],
    [/permission denied|too many authentication failures|no supported authentication methods/, "the runner refused this machine's key"],
    [/connection refused/, "the runner refused the connection"],
    [/timed out/, "the connection to the runner timed out"],
    [/no route to host|network is unreachable/, "the runner's network is unreachable"],
    [/connection closed|connection reset|broken pipe|kex_exchange_identification/, "the runner closed the connection"],
  ];
  const kind = kinds.find(([pattern]) => pattern.test(text))?.[1];
  return `ssh exited ${status ?? "on a signal"}${kind ? `: ${kind}` : ""}`;
}

function healthFile(env: Env) { return path.join(cacheDirectory(env), "runner-health.json"); }
export function readHealth(env: Env): Health | null {
  try { return JSON.parse(fs.readFileSync(healthFile(env), "utf8")) as Health; } catch { return null; }
}
function writeHealth(env: Env, health: Health): void {
  try {
    fs.mkdirSync(cacheDirectory(env), { recursive: true });
    const file = healthFile(env), next = `${file}.${process.pid}.next`;
    fs.writeFileSync(next, JSON.stringify(health.reason === undefined ? health : { ...health, reason: redact(health.reason) }));
    fs.renameSync(next, file);
  } catch { /* caching is off; every call probes */ }
}
/** Any runner-side failure keeps every caller here for 30 minutes, longer than
 * the publication's retries after 1, 5 and 15 minutes. */
export function markUnhealthy(env: Env, reason: string, now = Date.now()): void {
  writeHealth(env, { ...(readHealth(env) ?? { checkedAt: now }), healthy: false, reason, unhealthyUntil: now + UNHEALTHY_MS, checkedAt: now });
}

export function parseProbe(output: string, bunVersion: string): Omit<Health, "checkedAt"> {
  const fields = Object.fromEntries(output.split("\n").map(line => /^(\w+)=(.*)$/.exec(line.trim())).filter(Boolean).map(match => [match![1], match![2]]));
  const main = /^[0-9a-f]{40,64}$/.test(fields.main ?? "") ? fields.main : undefined;
  const reasons: string[] = [];
  if (fields.bun !== bunVersion) reasons.push(`the runner's Bun is ${fields.bun || "missing"}, this machine's ${bunVersion}`);
  if (!(Number(fields.disk) >= MIN_FREE_KB)) reasons.push("under 10 GB free on the runner");
  if (fields.manager !== "ok") reasons.push("the runner's user manager does not answer");
  if (!main) reasons.push("the runner's mirror is missing");
  return { healthy: reasons.length === 0, ...(reasons.length ? { reason: reasons.join("; ") } : {}), ...(main ? { main } : {}), runs: Number(fields.runs) || 0 };
}

function sshCommand(env: Env): string { return env.LLV_GATE_RUNNER_SSH || "ssh"; }
/** Never starts a connection master: a forked master would outlive this
 * command, and the caller's cleanup counts every survivor as a leak. */
function sshArgs(alias: string, command: string, extra: string[] = []): string[] {
  return ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ControlMaster=no", ...extra, alias, command];
}

const UNRESOLVED = "the runner's host name does not resolve";
/** A name lookup that fails is usually this machine's resolver catching up
 * (a network change, a restarted resolver), so it is asked again after 1 and
 * 3 s before the command runs here. Tests shorten the waits. */
function resolveRetries(env: Env): number[] {
  const wait = Number(env.LLV_GATE_RUNNER_RESOLVE_RETRY_MS);
  return env.LLV_GATE_RUNNER_RESOLVE_RETRY_MS && wait >= 0 ? [wait, wait] : [1_000, 3_000];
}
/** One SSH command bounded at 10 s, asked again while the host name does not
 * resolve. The reason says how often and for how long it was asked. */
export function sshProbe(env: Env, alias: string, command: string): { ok: true; stdout: string } | { ok: false; reason: string; unresolved: boolean } {
  const started = Date.now(), waits = resolveRetries(env);
  for (let tries = 1; ; tries++) {
    const result = spawnSync(sshCommand(env), sshArgs(alias, command), { encoding: "utf8", timeout: 10_000, env: process.env });
    if (result.status === 0) return { ok: true, stdout: result.stdout ?? "" };
    const reason = sshFailure(result.status, String(result.stderr ?? ""), !!result.error);
    if (!reason.endsWith(UNRESOLVED)) return { ok: false, reason, unresolved: false };
    const wait = waits[tries - 1];
    if (wait === undefined) return { ok: false, reason: `${reason} on this machine (asked ${tries} times over ${Math.round((Date.now() - started) / 1000)} s)`, unresolved: true };
    Bun.sleepSync(wait);
  }
}

export function health(env: Env, alias: string, now = Date.now()): Health {
  const cached = readHealth(env);
  if (cached?.unhealthyUntil && cached.unhealthyUntil > now) return { ...cached, healthy: false, reason: `marked unhealthy after a failed run (${cached.reason ?? "no reason recorded"}) until ${new Date(cached.unhealthyUntil).toISOString().slice(11, 16)}Z` };
  if (cached && !cached.unhealthyUntil && now - cached.checkedAt < HEALTH_TTL_MS && now >= cached.checkedAt) return cached;
  const result = sshProbe(env, alias, PROBE);
  const answer: Health = result.ok
    ? { checkedAt: now, ...parseProbe(result.stdout, Bun.version) }
    : { checkedAt: now, healthy: false, reason: result.reason };
  // An unresolved name is this machine's state, not the runner's: the next
  // call asks again instead of reading a cached refusal for a minute.
  if (result.ok || !result.unresolved) writeHealth(env, answer);
  return answer;
}

// ---------------------------------------------------------------- shipping the tree

export interface Shipment {
  tree: string; commit: string; head?: string; base?: string; parent?: string; bundle: string; changed: string[];
  /** A merge in progress: the commits being merged in that main already
   * holds, whose content is public. Empty outside a merge of main. */
  merged?: string[];
  /** The capture's own repository, its alternate and the commit the bundle leaves out. */
  gitDir: string; objects: string; prerequisite: string;
}

/** A bundle whose `refs/gate/tree` commit holds exactly the working tree.
 * Writes only into `scratch`: the checkout's index, refs and objects stay. */
export function ship(tree: Tree, scratch: string, mirrorMain: string | undefined): Shipment {
  const ship = path.join(scratch, "ship.git");
  const index = path.join(scratch, "index");
  const identity = { GIT_AUTHOR_NAME: "gate-run", GIT_AUTHOR_EMAIL: "gate-run@invalid", GIT_COMMITTER_NAME: "gate-run", GIT_COMMITTER_EMAIL: "gate-run@invalid", GIT_AUTHOR_DATE: "@0 +0000", GIT_COMMITTER_DATE: "@0 +0000" };
  const base = gitEnvironment(process.env);
  const objects = tree.kind === "git"
    ? path.join(gitOrThrow("capture", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: tree.root }), "objects")
    : path.join(fs.realpathSync(tree.record.repository), "objects");
  gitOrThrow("capture", ["init", "--quiet", "--bare", ship]);
  fs.writeFileSync(path.join(ship, "objects", "info", "alternates"), `${objects}\n`);
  const shipGit = (args: string[], extra: Env = {}) => gitOrThrow("capture", ["--git-dir", ship, ...args], { env: { ...base, ...identity, ...extra } });
  const has = (commit: string | undefined) => !!commit && git(["--git-dir", ship, "cat-file", "-e", `${commit}^{commit}`], { env: base }).ok;
  if (tree.kind === "git") {
    const head = gitOrThrow("capture", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: tree.root });
    const upstream = git(["rev-parse", "--verify", "-q", "refs/remotes/origin/main^{commit}"], { cwd: tree.root });
    if (!upstream.ok) throw new Error("capture: the checkout has no origin/main");
    const indexFile = gitOrThrow("capture", ["rev-parse", "--path-format=absolute", "--git-path", "index"], { cwd: tree.root });
    // A fresh index would drop tracked files that match an ignore rule.
    if (fs.existsSync(indexFile)) {
      fs.copyFileSync(indexFile, index);
      // The original's time, truncated to the millisecond and so never later:
      // git compares content for every entry as new as the index file.
      const { atime, mtime } = fs.statSync(indexFile);
      fs.utimesSync(index, atime, mtime);
    }
    const captureEnv = { ...base, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: path.join(ship, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    trustNoStat(tree.root, captureEnv);
    gitOrThrow("capture", [...STAT_TRUSTING_OFF, "add", "-A"], { cwd: tree.root, env: captureEnv });
    const treeId = gitOrThrow("capture", ["write-tree"], { cwd: tree.root, env: captureEnv });
    const commit = shipGit(["commit-tree", treeId, "-p", head, "-m", "gate-run"]);
    shipGit(["update-ref", "refs/gate/tree", commit]);
    shipGit(["update-ref", "refs/gate/head", head]);
    shipGit(["update-ref", "refs/gate/base", upstream.out]);
    const prerequisite = has(mirrorMain) ? mirrorMain! : shipGit(["merge-base", head, upstream.out]);
    const bundle = path.join(scratch, "run.bundle");
    shipGit(["bundle", "create", "--quiet", bundle, "refs/gate/tree", "refs/gate/head", "refs/gate/base", "--not", prerequisite]);
    const merged = mergeHeads(tree.root).filter(id => git(["--git-dir", ship, "merge-base", "--is-ancestor", id, upstream.out], { env: base }).ok);
    return { tree: treeId, commit, head, base: upstream.out, bundle, changed: [], gitDir: ship, objects, prerequisite, ...(merged.length ? { merged } : {}) };
  }
  const exported = tree.record.head;
  shipGit(["read-tree", exported], { GIT_INDEX_FILE: index });
  const captureEnv = { ...base, GIT_DIR: ship, GIT_WORK_TREE: tree.root, GIT_INDEX_FILE: index };
  gitOrThrow("capture", [...STAT_TRUSTING_OFF, "add", "-A"], { cwd: tree.root, env: captureEnv });
  const treeId = gitOrThrow("capture", ["write-tree"], { cwd: tree.root, env: captureEnv });
  // The merge base with main lets the bundle leave out everything main has,
  // and the lane's changes are exactly what differs from it.
  const repositoryMain = git(["--git-dir", tree.record.repository, "merge-base", exported, "refs/remotes/origin/main"]);
  const parent = repositoryMain.ok ? repositoryMain.out : has(mirrorMain) ? mirrorMain! : null;
  if (!parent) throw new Error("capture: the export shares no commit with main");
  const commit = shipGit(["commit-tree", treeId, "-p", parent, "-m", "gate-run"]);
  shipGit(["update-ref", "refs/gate/tree", commit]);
  const bundle = path.join(scratch, "run.bundle");
  shipGit(["bundle", "create", "--quiet", bundle, "refs/gate/tree", "--not", parent]);
  const changed = shipGit(["diff", "--name-only", "-z", "--diff-filter=ACMRT", parent, commit]).split("\0").filter(Boolean);
  return { tree: treeId, commit, parent, bundle, changed, gitDir: ship, objects, prerequisite: parent };
}

/** The commits a merge in progress brings in (`MERGE_HEAD`, one per line for
 * an octopus), or none. A line that names no commit is left out: its content
 * is then read as any other change on top of the head. */
function mergeHeads(root: string): string[] {
  const file = git(["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"], { cwd: root });
  if (!file.ok) return [];
  let text: string;
  try { text = fs.readFileSync(file.out, "utf8"); } catch { return []; }
  const heads: string[] = [];
  for (const line of text.split("\n").map(entry => entry.trim())) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(line)) continue;
    const commit = git(["rev-parse", "--verify", "-q", `${line}^{commit}`], { cwd: root });
    if (commit.ok && commit.out === line) heads.push(line);
  }
  return heads;
}

/** Settings under which `add -A` would keep an entry's recorded blob or mode
 * without reading the file: with core.fileMode or core.symlinks off, an
 * executable bit or a link replaced by a file keeps the index's mode. */
const STAT_TRUSTING_OFF = ["-c", "core.fsmonitor=false", "-c", "core.ignoreStat=false", "-c", "core.checkStat=default", "-c", "core.fileMode=true", "-c", "core.symlinks=true", "-c", "gc.auto=0"];

/** An assume-unchanged entry keeps its recorded blob whatever the file holds,
 * so the flag is cleared in the capture's own index copy. A skip-worktree
 * entry stands for a file this checkout does not have (a sparse checkout):
 * neither the old blob nor a deletion is the tree here, so such a checkout
 * runs here. */
function trustNoStat(root: string, env: Env): void {
  const entries = gitOrThrow("capture", ["ls-files", "-v", "-z"], { cwd: root, env }).split("\0").filter(Boolean);
  const assumed: string[] = [];
  for (const entry of entries) {
    const tag = entry[0]!, name = entry.slice(2);
    if (tag === "S" || tag === "s") throw new Error("capture: the checkout has skip-worktree entries (a sparse checkout), whose files are not here");
    if (tag !== tag.toUpperCase()) assumed.push(name);
  }
  if (assumed.length) gitOrThrow("capture", [...STAT_TRUSTING_OFF, "update-index", "--no-assume-unchanged", "-z", "--stdin"], { cwd: root, env, input: `${assumed.join("\0")}\0` });
}

// ---------------------------------------------------------------- privacy

type Admission = { start: number; end: number };
type CacheEntry = { ok: boolean; at: number; line?: string; admission?: Admission };
function privacyKey(parts: string[]): string { return createHash("sha256").update(parts.join("\0")).digest("hex"); }
function readPrivacyCache(env: Env): Record<string, CacheEntry> {
  try { return JSON.parse(fs.readFileSync(path.join(cacheDirectory(env), "privacy-cache.json"), "utf8")); } catch { return {}; }
}
function writePrivacyCache(env: Env, cache: Record<string, CacheEntry>): void {
  try {
    const entries = Object.entries(cache).sort((a, b) => b[1].at - a[1].at).slice(0, PRIVACY_ENTRIES);
    const file = path.join(cacheDirectory(env), "privacy-cache.json"), next = `${file}.${process.pid}.next`;
    fs.mkdirSync(cacheDirectory(env), { recursive: true });
    fs.writeFileSync(next, JSON.stringify(Object.fromEntries(entries)));
    fs.renameSync(next, file);
  } catch { /* uncached */ }
}

/** Everything outside the tree that the gate's verdict depends on: the known
 * values by content and every other privacy setting by value. The committed
 * catalog is part of the tree. */
function privacySettingsDigest(env: Env): string {
  const knownValues = env.LLV_PRIVACY_KNOWN_VALUES_FILE;
  let digest = "none";
  try { if (knownValues) digest = createHash("sha256").update(fs.readFileSync(knownValues)).digest("hex"); } catch { digest = "unreadable"; }
  // The scan sets the fingerprint catalog to the captured tree's own.
  const others = Object.keys(env).filter(name => name.startsWith("LLV_PRIVACY_") && !["LLV_PRIVACY_KNOWN_VALUES_FILE", "LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE"].includes(name)).sort();
  return privacyKey([digest, ...others.map(name => `${name}=${env[name] ?? ""}`)]);
}

/** Where the lane's changes start: the merge base with main, or an export's parent. */
function scanBase(tree: Tree, shipment: Shipment): string | null {
  if (tree.kind === "export") return shipment.parent ?? null;
  const mergeBase = git(["--git-dir", shipment.gitDir, "merge-base", shipment.head!, shipment.base!], { env: gitEnvironment(process.env) });
  return mergeBase.ok ? mergeBase.out : null;
}

/** The verdict's subject: the captured commit (its tree and head), where the
 * lane starts, and the privacy settings. Main's tip and the mirror's are left
 * out: what they exclude from the bundle is public, and a push whose phases
 * fetch main in between asks about the same tree. */
function shipmentPrivacyKey(tree: Tree, shipment: Shipment, env: Env): string {
  return privacyKey(["v3", tree.kind, shipment.commit, shipment.head ?? "", scanBase(tree, shipment) ?? "none", privacySettingsDigest(env),
    // A merge's public parents narrow what is read whole.
    ...(shipment.merged?.length ? [`merged:${shipment.merged.join(",")}`] : [])]);
}

/** Files the tree's own gate reads to reach a verdict besides its subject:
 * its import closure (checked by a test), its catalog and its dependencies. */
const GATE_INPUT = /^(?:scripts\/(?:generate-)?privacy-[^/]+|src\/lib\/privacy\/.+|src\/lib\/environmentIsolation\.ts|package\.json|bun\.lock)$/;
export const isGateInput = (name: string) => GATE_INPUT.test(name);

/** Text whose verdict depends only on its name, its bytes, the gate and the
 * known values: no media kind (whose provenance reads other files), no
 * vendored file (whose exemptions read the vendor root) and nothing a media
 * signature could claim. Its pass is reusable under the same gate and values. */
const REUSABLE_TEXT = new Set([".cjs", ".css", ".csv", ".js", ".json", ".jsx", ".lock", ".md", ".mdx", ".mjs", ".py", ".sh", ".sql", ".toml", ".ts", ".tsx", ".txt", ".xml", ".yaml", ".yml"]);
export function reusableText(name: string, head: Buffer): boolean {
  if (name.startsWith("vendor/") || !REUSABLE_TEXT.has(path.extname(name).toLowerCase())) return false;
  const prefix = head.subarray(0, 12);
  if (prefix.some(byte => !(byte === 0x09 || byte === 0x0a || byte === 0x0d || (byte >= 0x20 && byte <= 0x7e)))) return false;
  const text = prefix.toString("latin1");
  return !/^(?:BM|II|MM|ID3|RIFF|GIF8)/.test(text) && text.slice(4, 8) !== "ftyp";
}
function fileHead(file: string): Buffer | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const buffer = Buffer.alloc(12);
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, 12, 0));
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Names and blobs that passed a whole scan, per gate and privacy settings.
 * A later scan reads a file again only when its blob under that name never
 * passed: a lane's next commit, or the next phase of a push, scans what it
 * changed. Commit messages and identities are read again every time. */
type PassLedger = Record<string, { at: number; pairs: string[] }>;
const PASS_KEYS = 32, PASS_PAIRS = 50_000;
function readPasses(env: Env): PassLedger {
  try { return JSON.parse(fs.readFileSync(path.join(cacheDirectory(env), "privacy-passes.json"), "utf8")); } catch { return {}; }
}
function recordPasses(env: Env, key: string, pairs: string[], now = Date.now()): void {
  if (!pairs.length) return;
  try {
    const ledger = readPasses(env);
    const merged = [...new Set([...pairs, ...(ledger[key]?.pairs ?? [])])].slice(0, PASS_PAIRS);
    ledger[key] = { at: now, pairs: merged };
    const entries = Object.entries(ledger).sort((a, b) => b[1].at - a[1].at).slice(0, PASS_KEYS);
    const file = path.join(cacheDirectory(env), "privacy-passes.json"), next = `${file}.${process.pid}.next`;
    fs.mkdirSync(cacheDirectory(env), { recursive: true });
    fs.writeFileSync(next, JSON.stringify(Object.fromEntries(entries)));
    fs.renameSync(next, file);
  } catch { /* the next scan reads everything */ }
}

/** One scan per subject at a time: the phases of one push (and several
 * agents on one lane) capture the same tree within seconds of each other. The
 * first claims the subject; the others wait for its cached answer. */
type Flight = { owner: true; release: () => void; observe: (start: number, end: number) => void; left: number }
  | { owner: false; entry: CacheEntry } | { owner: false; waited: number };
async function claimScan(env: Env, key: string, until: number, signal?: AbortSignal): Promise<Flight> {
  const started = Date.now();
  const mirror = cpuWaitWriter(asProcessEnv(env));
  let credit = 0;
  // The owner records the same interval on the live claim and the cached
  // answer, so a follower waking after release also sees its final end.
  const share = (wait?: Admission) => {
    if (!wait || !Number.isSafeInteger(wait.start) || !Number.isSafeInteger(wait.end)) return;
    const start = Math.max(started, wait.start), end = Math.min(Date.now(), wait.end);
    if (end - start <= credit || end - start > SCAN_ADMISSION_MS) return;
    mirror(start, end, true);
    credit = end - start;
  };
  const left = () => until + credit - Date.now();
  const expired = (): Flight => ({ owner: false, waited: Date.now() - started });
  const alone = (): Flight => ({ owner: true, release: () => {}, observe: () => {}, left: left() });
  const dir = path.join(cacheDirectory(env), "privacy-scans");
  try { fs.mkdirSync(dir, { recursive: true }); } catch { return alone(); }
  const file = path.join(dir, `${key}.lock`);
  const self = `${process.pid} ${processStart(process.pid) ?? "?"}`;
  let announced = false;
  for (;;) {
    if (signal?.aborted) return expired();
    const hit = readPrivacyCache(env)[key];
    if (hit && hit.line !== PRIVACY_SLOT_UNAVAILABLE) {
      share(hit.admission);
      return left() > 0 ? { owner: false, entry: hit } : expired();
    }
    try {
      fs.writeFileSync(file, self, { flag: "wx" });
      let claim = self;
      const release = () => { try { if (fs.readFileSync(file, "utf8") === claim) fs.rmSync(file); } catch { /* gone */ } };
      const observe = (start: number, end: number) => {
        const next = `${file}.${process.pid}.next`;
        const update = `${self} ${start} ${end}`;
        try {
          fs.writeFileSync(next, update);
          fs.renameSync(next, file);
          claim = update;
        } catch { /* The owner's own ledger remains authoritative. */ }
      };
      // The previous holder writes its answer before it lets go.
      const answered = readPrivacyCache(env)[key];
      if (answered && answered.line !== PRIVACY_SLOT_UNAVAILABLE) {
        release();
        share(answered.admission);
        return left() > 0 ? { owner: false, entry: answered } : expired();
      }
      if (left() <= 0) { release(); return expired(); }
      return { owner: true, release, observe, left: left() };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return alone();
    }
    let holder = "";
    try { holder = fs.readFileSync(file, "utf8"); } catch { if (left() <= 0) return expired(); continue; }
    const [pid, start, from, to] = holder.split(" ");
    if (!pid || processStart(Number(pid)) !== start) {
      try { if (fs.readFileSync(file, "utf8") === holder) fs.rmSync(file); } catch { /* raced */ }
      if (left() <= 0) return expired();
      continue;
    }
    share({ start: Number(from), end: Number(to) });
    if (left() <= 0) return expired();
    if (!announced) {
      console.error("gate-runner: waiting for the privacy scan of the same tree");
      announced = true;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(0, left()))));
  }
}
function processStart(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "latin1");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch { return null; }
}

/** What a caller learns about a scan in progress: main reports a stop that
 * arrives during it with these. */
export interface ScanProgress { startedAt?: number; budget?: ScanBudget }
/** A TERM or INT this client itself received, recorded by main's handlers. */
let clientStop: NodeJS.Signals | null = null;
export function noteClientStop(signal: NodeJS.Signals): void { clientStop ??= signal; }

/** The tree's own privacy gate, here, before anything leaves this machine.
 *
 * Its subject is the shipment, never the live checkout: the captured tree is
 * checked out from the capture's objects into scratch, the gate there is the
 * captured tree's own, and in a git work tree the scan's `HEAD` is the head
 * the bundle carries. In a git work tree the lane's commits are read as the
 * pre-push gate reads them (`--added-lines --check-commits`), which covers
 * every version a commit brought, and files changed on top of the head are
 * read whole. Every other blob the bundle carries and every path name it
 * carries are scanned as well. The cache key names only object ids, so an
 * edit made after capture can neither change the subject nor seed an entry. */
export async function privacy(tree: Tree, shipment: Shipment, env: Env, signal?: AbortSignal, progress: ScanProgress = {}): Promise<{ ok: true } | { ok: false; line: string; unfinished?: true }> {
  let key = shipmentPrivacyKey(tree, shipment, env);
  const hit = readPrivacyCache(env)[key];
  if (hit && hit.line !== PRIVACY_SLOT_UNAVAILABLE) return hit.ok ? { ok: true } : { ok: false, line: hit.line ?? "refused" };
  const chain = callers();
  const now = Date.now();
  const enclosing = bounds(chain, "/proc", now);
  for (const bound of enclosing) {
    const waited = bound.endsAt - bound.startedAt - bound.allowanceMs;
    if (waited > 0) console.error(`gate-runner: ${bound.label} excluded ${waited} ms waiting for admission before the privacy scan`);
  }
  const budget = scanBudget(env, now, enclosing);
  progress.budget = budget;
  progress.startedAt = Date.now();
  const flight = await claimScan(env, key, progress.startedAt + budget.ms, signal);
  if (!flight.owner) {
    if ("entry" in flight) return flight.entry.ok ? { ok: true } : { ok: false, line: flight.entry.line ?? "refused" };
    return { ok: false, line: `a concurrent scan of the same tree did not finish within ${Math.round(flight.waited / 1000)} s (${budget.source})`, unfinished: true };
  }
  try {
    let slot, admission: Admission | undefined;
    if (tree.kind === "git" && env.CI === undefined) {
      try {
        slot = await installedPrivacyAdmission()?.(asProcessEnv(env), signal, {
          timeoutMs: SCAN_ADMISSION_MS,
          observeWait(start, end) {
            admission = { start, end };
            flight.observe(start, end);
          },
        });
      }
      catch { return { ok: false, line: PRIVACY_SLOT_UNAVAILABLE, unfinished: true }; }
    }
    let verdict: ScanVerdict;
    try {
      // Catalog files may have refreshed while waiting for machine admission.
      if (slot) key = shipmentPrivacyKey(tree, shipment, env);
      progress.startedAt = Date.now();
      verdict = await scanShipment(tree, shipment, env, { until: progress.startedAt + flight.left, budget, startedAt: progress.startedAt, slotFd: slot?.fd, signal });
    } finally { slot?.release(); }
    // A configuration error, an unreadable capture or a scan that ran out of
    // time says nothing about the tree.
    if (verdict.ok || verdict.cacheable) {
      const cache = readPrivacyCache(env);
      cache[key] = { ok: verdict.ok, at: Date.now(), admission, ...(verdict.ok ? {} : { line: verdict.line }) };
      writePrivacyCache(env, cache);
    }
    return verdict.ok ? { ok: true } : { ok: false, line: verdict.line, ...(verdict.unfinished ? { unfinished: true as const } : {}) };
  } finally { flight.release(); }
}

export interface ScanBudget { ms: number; source: string }
/** The tree's own gate needs about 150 CPU-seconds for a large lane, longer
 * on a busy machine (§8.12). It gets what is left of the push budget less a
 * minute, or 15 minutes without one; inside a caller that ends the command
 * at a deadline of its own (an owned run, a `timeout`), at most half of what
 * that caller has left, so the deadline never lands inside the scan and a
 * fallback here keeps the other half. Tests set it outright. */
export function scanBudget(env: Env, now = Date.now(), enclosing: Bound[] = []): ScanBudget {
  const override = Number(env.LLV_GATE_RUNNER_SCAN_TIMEOUT_MS);
  if (Number.isSafeInteger(override) && override > 0) return { ms: override, source: "LLV_GATE_RUNNER_SCAN_TIMEOUT_MS" };
  let budget: ScanBudget = { ms: 15 * 60_000, source: "the default budget" };
  const deadline = Number(env.LLV_GATE_PUSH_DEADLINE);
  if (env.LLV_GATE_PUSH_DEADLINE && Number.isFinite(deadline)) budget = { ms: Math.max(30_000, Math.floor(deadline - now - 60_000)), source: "the push deadline less a minute" };
  for (const bound of enclosing) {
    const half = Math.max(10_000, Math.floor((bound.endsAt - now) / 2));
    if (half < budget.ms) budget = { ms: half, source: `half of what the enclosing ${bound.label} had left` };
  }
  return budget;
}
export function scanBudgetMs(env: Env, now = Date.now()): number { return scanBudget(env, now).ms; }

type ScanVerdict = { ok: true } | { ok: false; line: string; cacheable: boolean; unfinished?: true };
interface ScanOptions { until: number; budget: ScanBudget; startedAt: number; slotFd?: number; signal?: AbortSignal }
type Ended = { kind: "exit"; code: number | null; signal: NodeJS.Signals | null; output: string } | { kind: "budget" } | { kind: "cancelled" };

const OUTPUT_TAIL = 4 * 1024 * 1024;
/** The gate as a child this client waits for without blocking its own event
 * loop, so a stop this client receives is seen and attributed while the scan
 * runs. The client ends the child only at its budget or on cancellation. */
function runGate(argv: string[], cwd: string, env: Env, until: number, slotFd: number | undefined, signal?: AbortSignal): Promise<Ended> {
  return new Promise(resolve => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: asProcessEnv(env), stdio: ["ignore", "pipe", "pipe", ...(slotFd === undefined ? [] : [slotFd])] });
    let output = "", ended: "budget" | "cancelled" | null = null;
    const keep = (chunk: Buffer) => { output += chunk.toString("utf8"); if (output.length > OUTPUT_TAIL) output = output.slice(-OUTPUT_TAIL); };
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    const stop = (why: "budget" | "cancelled") => { if (ended) return; ended = why; try { child.kill("SIGKILL"); } catch { /* gone */ } };
    const timer = setTimeout(() => stop("budget"), Math.max(0, until - Date.now()));
    const abort = () => stop("cancelled");
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    let settled = false;
    const finish = (value: Ended) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(value);
    };
    // A gate that could not start is no verdict on the tree.
    child.once("error", error => finish({ kind: "exit", code: 70, signal: null, output: `${output}\nthe gate could not start: ${error.message}` }));
    child.once("close", (code, killed) => finish(ended ? { kind: ended } : { kind: "exit", code, signal: killed, output }));
  });
}

async function scanShipment(tree: Tree, shipment: Shipment, env: Env, options: ScanOptions): Promise<ScanVerdict> {
  const { until, budget, startedAt, slotFd, signal } = options;
  const scratch = fs.mkdtempSync(path.join(path.dirname(shipment.gitDir), "privacy-"));
  try {
    const base = gitEnvironment(process.env);
    const captured = (args: string[], options: { env?: Env; input?: string } = {}) => git(["--git-dir", shipment.gitDir, ...args], { env: { ...base, ...options.env }, input: options.input });
    const from = scanBase(tree, shipment);
    if (!from) return { ok: false, line: "no merge base with origin/main", cacheable: false };

    // What earlier whole scans under the same gate and settings passed.
    const listing = captured(["ls-tree", "-r", "-z", shipment.tree]);
    if (!listing.ok) return { ok: false, line: "the capture's objects are unreadable", cacheable: false };
    const entries = new Map<string, { mode: string; blob: string }>();
    for (const entry of listing.out.split("\0").filter(Boolean)) {
      const match = /^(\d+) blob ([0-9a-f]+)\t([^]*)$/.exec(entry);
      if (match) entries.set(match[3]!, { mode: match[1]!, blob: match[2]! });
    }
    const gateInputs = [...entries].filter(([name]) => isGateInput(name)).sort(([a], [b]) => a.localeCompare(b)).map(([name, entry]) => `${entry.mode} ${entry.blob}\t${name}`);
    const ledgerKey = privacyKey(["passes-v1", privacyKey(gateInputs), privacySettingsDigest(env)]);
    const passed = new Set(readPasses(env)[ledgerKey]?.pairs ?? []);
    const pairs: string[] = [];
    const reusable = (name: string, blob: string, mode: string, file: string) => {
      if (mode !== "100644" && mode !== "100755") return;
      const head = fileHead(file);
      if (head && reusableText(name, head)) pairs.push(`${blob}\t${name}`);
    };

    // 1. The captured tree, checked out from the capture's objects.
    const scan = path.join(scratch, "tree");
    /** Gate runs, in order; the first refusal ends the scan. */
    const runs: string[][] = [];
    let subject: string[];
    if (tree.kind === "git") {
      if (!git(["init", "--quiet", scan], { env: base }).ok) return { ok: false, line: "the capture could not be checked out for the scan", cacheable: false };
      fs.writeFileSync(path.join(scan, ".git", "objects", "info", "alternates"), `${path.join(shipment.gitDir, "objects")}\n${shipment.objects}\n`);
      const scanGit = (args: string[]) => git(["-C", scan, "-c", "core.hooksPath=/dev/null", ...args], { env: base });
      if (!scanGit(["update-ref", "--no-deref", "HEAD", shipment.head!]).ok || !scanGit(["read-tree", "--reset", "-u", shipment.tree]).ok) {
        return { ok: false, line: "the capture could not be checked out for the scan", cacheable: false };
      }
      // The lane's commits, as the pre-push gate reads them for publication:
      // every commit from the merge base to the head, its message, its
      // identities and the lines it adds (a whole blob when it is binary),
      // merges through their combined diff. What a lane file shares with
      // its merge base is main's, and public. Reading every file a lane
      // touches whole re-read main's large shared files and each earlier
      // version of them, and ran past its budget on a merge of main.
      runs.push(["--repository", scan, "--base", from, "--check-commits", "--require-known-values", "--added-lines"]);
      // What the captured tree changes on top of its head has no commit to
      // read: those files are read whole.
      const uncommitted = captured(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACMRT", shipment.head!, shipment.tree]);
      if (!uncommitted.ok) return { ok: false, line: "the capture's objects are unreadable", cacheable: false };
      subject = uncommitted.out.split("\0").filter(Boolean);
      // A merge of main in progress: a file the tree holds exactly as a
      // merged parent main already published is main's, and public. Only
      // what differs from every such parent (the lane's side is the head)
      // is read whole: a resolution, or an edit made during the merge.
      // Reading every file main changed since the lane's base ran the
      // pre-commit scan past its budget.
      for (const parent of shipment.merged ?? []) {
        const differs = captured(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACMRT", parent, shipment.tree]);
        if (!differs.ok) return { ok: false, line: "the capture's objects are unreadable", cacheable: false };
        const own = new Set(differs.out.split("\0").filter(Boolean));
        subject = subject.filter(name => own.has(name));
      }
      const unread = subject.filter(name => !passed.has(`${entries.get(name)?.blob}\t${name}`));
      if (unread.length) runs.push(["--repository", scan, "--base", from, "--require-known-values", "--paths", ...unread.map(name => path.join(scan, name))]);
    } else {
      fs.mkdirSync(scan);
      const checkout = captured(["read-tree", "--reset", "-u", shipment.tree], { env: { GIT_WORK_TREE: scan, GIT_INDEX_FILE: path.join(scratch, "index") } });
      if (!checkout.ok) return { ok: false, line: "the capture could not be checked out for the scan", cacheable: false };
      subject = shipment.changed;
      const unread = subject.filter(name => !passed.has(`${entries.get(name)?.blob}\t${name}`));
      if (unread.length) runs.push(["--repository", scan, "--require-known-values", "--paths", ...unread]);
    }
    const unfinished = (): ScanVerdict => ({ ok: false, line: `it did not finish within ${Math.round(budget.ms / 1000)} s (${budget.source})`, cacheable: false, unfinished: true });
    const gate = async (args: string[]): Promise<ScanVerdict> => {
      if (until - Date.now() <= 0) return unfinished();
      const ended = await runGate([process.execPath, path.join(scan, "scripts", "privacy-publication-gate.ts"), ...args], scan,
        { ...gitEnvironment(env), ...(slotFd === undefined ? {} : { LLV_GATE_LOCK_DIR: path.resolve(scratch) }),
          LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: path.join(scan, "scripts", "privacy-known-value-fingerprints.json"), LLV_GATE_RUNNER: "off" }, until, slotFd, signal);
      if (ended.kind === "cancelled") return { ok: false, line: "the scan was cancelled", cacheable: false, unfinished: true };
      if (ended.kind === "budget") return unfinished();
      if (ended.code === 0) return { ok: true };
      if (ended.signal) return outsideStop(ended.signal, startedAt);
      const line = ended.output.split("\n").map(text => text.trim()).filter(Boolean).at(-1) ?? `exit ${ended.code}`;
      if (ended.code === 75 || line === PRIVACY_SLOT_UNAVAILABLE) return { ok: false, line: line.slice(0, 200), cacheable: false, unfinished: true };
      return { ok: false, line: line.slice(0, 200), cacheable: ended.code === 1 && !/configuration_error/.test(ended.output) };
    };
    for (const args of runs) {
      const verdict = await gate(args);
      if (!verdict.ok) return verdict;
    }
    for (const name of subject) {
      const entry = entries.get(name);
      if (entry) reusable(name, entry.blob, entry.mode, path.join(scan, name));
    }

    // 2. What else the bundle carries: blobs outside that scan, and every name.
    const scanned = new Set<string>();
    const changed = captured(["diff", "--name-only", "-z", "--diff-filter=ACMRT", from, shipment.commit]);
    if (!changed.ok) return { ok: false, line: "the capture's objects are unreadable", cacheable: false };
    for (const name of changed.out.split("\0").filter(Boolean)) {
      const entry = entries.get(name);
      if (entry) scanned.add(entry.blob);
    }
    if (tree.kind === "git") {
      // Every blob a lane commit brings was read by the commit walk above:
      // the lines it adds over its first parent, and the rest is a parent's,
      // read in its own commit or public in main. A version a later commit
      // replaced or deleted is among them.
      const committed = captured(["rev-list", "--objects", "refs/gate/head", "--not", shipment.prerequisite, "refs/gate/base"]);
      if (!committed.ok) return { ok: false, line: "the bundle's objects are unreadable", cacheable: false };
      for (const line of committed.out.split("\n")) if (line) scanned.add(line.split(" ")[0]!);
    }
    const tips = tree.kind === "git" ? ["refs/gate/tree", "refs/gate/head"] : ["refs/gate/tree"];
    const objects = captured(["rev-list", "--objects", ...tips, "--not", shipment.prerequisite, ...(tree.kind === "git" ? ["refs/gate/base"] : [])]);
    if (!objects.ok) return { ok: false, line: "the bundle's objects are unreadable", cacheable: false };
    const lines = objects.out.split("\n").filter(Boolean).map(line => /^([0-9a-f]{40,64})(?: (.*))?$/.exec(line));
    // A name git could not print on one line hides which object follows it.
    if (lines.some(match => !match)) return { ok: false, line: "the bundle carries a path name the scan cannot read", cacheable: true };
    const named = (lines as RegExpExecArray[]).filter(match => match[2] !== undefined);
    // rev-list names each object once; the commits' own changes name every
    // path any transmitted tree holds.
    const touched = captured(["log", "-z", "--format=", "--name-only", "-m", "--no-renames", ...tips, "--not", shipment.prerequisite, ...(tree.kind === "git" ? ["refs/gate/base"] : [])]);
    if (!touched.ok) return { ok: false, line: "the bundle's objects are unreadable", cacheable: false };
    const types = captured(["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: named.map(match => `${match[1]}\n`).join("") });
    if (!types.ok) return { ok: false, line: "the bundle's objects are unreadable", cacheable: false };
    const blobs = new Set(types.out.split("\n").filter(line => line.endsWith(" blob")).map(line => line.split(" ")[0]!));
    const names = new Set(touched.out.split("\0").map(name => name.trim()).filter(Boolean));
    const unscanned: [string, string][] = [];
    for (const match of named) {
      if (match[2]) names.add(match[2]);
      if (blobs.has(match[1]!) && !scanned.has(match[1]!) && !passed.has(`${match[1]}\t${match[2]}`)) unscanned.push([match[1]!, match[2]!]);
    }
    const history = path.join(scratch, "history");
    const extra = path.join(history, "names.txt");
    fs.mkdirSync(history);
    fs.writeFileSync(extra, `${[...names].sort().join("\n")}\n`);
    // One layer per reuse of a name, so each blob keeps the name it travelled under.
    const layers: string[][] = [];
    const taken: Set<string>[] = [];
    const written: [string, string, string][] = [];
    for (const [id, name] of unscanned) {
      if (name.split("/").some(segment => segment === "" || segment === "." || segment === ".." || segment === ".git")) return { ok: false, line: "the bundle carries an unsafe path name", cacheable: true };
      let layer = taken.findIndex(set => !set.has(name));
      if (layer < 0) { layer = taken.length; taken.push(new Set()); layers.push([]); }
      taken[layer]!.add(name);
      const target = path.join(history, `layer-${layer}`, name);
      const body = spawnSync("git", ["--git-dir", shipment.gitDir, "cat-file", "blob", id], { env: asProcessEnv(base), maxBuffer: 256 * 1024 * 1024 });
      if (body.status !== 0) return { ok: false, line: "the bundle's objects are unreadable", cacheable: false };
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body.stdout);
      layers[layer]!.push(target);
      written.push([id, name, target]);
    }
    if (!layers.length) {
      const verdict = await gate(["--repository", history, "--require-known-values", "--paths", extra]);
      if (!verdict.ok) return verdict;
    }
    for (const [index, files] of layers.entries()) {
      const verdict = await gate(["--repository", path.join(history, `layer-${index}`), "--require-known-values", "--paths", ...files, ...(index === 0 ? [extra] : [])]);
      if (!verdict.ok) return verdict;
    }
    for (const [id, name, target] of written) reusable(name, id, "100644", target);
    recordPasses(env, ledgerKey, pairs);
    return { ok: true };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** The gate died of a signal this client did not send. Either the stop was
 * meant for the whole command (this client got it too and main reports it as
 * a cancellation), or something ended the scan process alone; the line then
 * names the callers and the deadline that had come, if one had. */
async function outsideStop(signal: NodeJS.Signals, startedAt: number): Promise<ScanVerdict> {
  const at = Date.now();
  // A stop sent to the whole process group reaches this client in the same
  // instant; its handler runs on the next turn of the event loop.
  await new Promise(resolve => setTimeout(resolve, 300));
  const seconds = Math.round((at - startedAt) / 1000);
  if (clientStop) return { ok: false, line: `${clientStop} reached this command during the scan after ${seconds} s`, cacheable: false, unfinished: true };
  const chain = callers();
  const due = expired(bounds(chain, "/proc", at), at);
  return { ok: false, line: `the scan process alone was ended by ${signal} after ${seconds} s, not by this client${due ? `; the ${due.label} deadline had come` : ""} (callers: ${describe(chain)})`, cacheable: false, unfinished: true };
}

// ---------------------------------------------------------------- the stream

export type Control = { kind: "started" } | { kind: "setup-failed"; step: string; detail: string } | { kind: "end"; code: number; tree: string } | { kind: "no-verdict"; reason: string };
export function parseControl(text: string): Control | null {
  if (text === "started") return { kind: "started" };
  let match = /^setup-failed (\S+(?: check)?) ?(.*)$/.exec(text);
  if (match) return { kind: "setup-failed", step: match[1]!, detail: match[2] ?? "" };
  match = /^end (\d{1,3}) ([0-9a-f]{40,64})$/.exec(text);
  if (match) return { kind: "end", code: Number(match[1]), tree: match[2]! };
  match = /^no-verdict (.+)$/.exec(text);
  if (match) return { kind: "no-verdict", reason: match[1]! };
  return null;
}

/** Splits the session's standard error into the command's bytes and control
 * records. A record is "\n<nonce> <record>\n"; its leading newline is removed
 * with it, so the command's bytes arrive unchanged. */
export class Demux {
  private pending = Buffer.alloc(0);
  private readonly marker: Buffer;
  constructor(nonce: string, private readonly emit: (bytes: Buffer) => void, private readonly control: (record: Control | null, raw: string) => void) {
    this.marker = Buffer.from(`\n${nonce} `);
  }
  push(chunk: Buffer): void {
    this.pending = Buffer.concat([this.pending, chunk]);
    for (;;) {
      const at = this.pending.indexOf(this.marker);
      if (at < 0) {
        const keep = Math.min(this.pending.length, this.marker.length - 1);
        // Hold back a tail that could be the start of a marker.
        let cut = this.pending.length - keep;
        for (let size = keep; size > 0; size--) {
          if (this.pending.subarray(this.pending.length - size).equals(this.marker.subarray(0, size))) { cut = this.pending.length - size; break; }
          if (size === 1) cut = this.pending.length;
        }
        if (cut > 0) { this.emit(this.pending.subarray(0, cut)); this.pending = this.pending.subarray(cut); }
        return;
      }
      const end = this.pending.indexOf(0x0a, at + this.marker.length);
      if (end < 0) {
        if (at > 0) { this.emit(this.pending.subarray(0, at)); this.pending = this.pending.subarray(at); }
        return;
      }
      if (at > 0) this.emit(this.pending.subarray(0, at));
      const raw = this.pending.subarray(at + this.marker.length, end).toString("utf8");
      this.control(parseControl(raw), raw);
      this.pending = this.pending.subarray(end + 1);
    }
  }
  end(): void { if (this.pending.length) this.emit(this.pending); this.pending = Buffer.alloc(0); }
}

// ---------------------------------------------------------------- returned outputs

export interface TarEntry { name: string; body: Buffer }
/** A ustar stream of regular files only; anything else refuses the whole return. */
export function readUstar(data: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  const text = (start: number, length: number) => { const raw = data.subarray(start, start + length); const nul = raw.indexOf(0); return raw.subarray(0, nul < 0 ? length : nul).toString("utf8"); };
  for (;;) {
    if (offset + 512 > data.length) throw new Error("the archive ends inside a header");
    const header = data.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) return entries;
    let sum = 0;
    for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 32 : header[index]!;
    if (parseInt(text(offset + 148, 8).trim() || "x", 8) !== sum) throw new Error("an archive header fails its checksum");
    const type = String.fromCharCode(header[156]!);
    if (type !== "0" && type !== "\0") throw new Error(`an archive entry is not a regular file (type ${JSON.stringify(type)})`);
    const prefix = text(offset + 345, 155), base = text(offset + 0, 100);
    const name = prefix ? `${prefix}/${base}` : base;
    const size = parseInt(text(offset + 124, 12).trim() || "x", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("an archive entry has no valid size");
    offset += 512;
    if (offset + size > data.length) throw new Error("the archive ends inside an entry");
    entries.push({ name, body: Buffer.from(data.subarray(offset, offset + size)) });
    offset += Math.ceil(size / 512) * 512;
  }
}

/** Two output roots overlap when one is the other or lies inside it. */
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);
/** Where `target` really is: its nearest existing ancestor resolved through
 * every link, with the missing rest appended. A missing directory beneath a
 * link to the checkout is the checkout's. Null when an existing entry on the
 * way cannot be resolved (a dangling link, a loop, no permission). */
function realOutputPath(target: string): string | null {
  const missing: string[] = [];
  for (let dir = path.resolve(target); ; dir = path.dirname(dir)) {
    try { return path.join(fs.realpathSync(dir), ...missing); }
    catch {
      if (fs.lstatSync(dir, { throwIfNoEntry: false }) || path.dirname(dir) === dir) return null;
      missing.unshift(path.basename(dir));
    }
  }
}

/** Output directories that coincide, nest, or reach the checkout would let one
 * returned entry land under another root. On success, every root resolved. */
function resolveOutputs(root: string, outputs: Record<string, string>): { conflict: string } | { root: string; outputs: Record<string, string> } {
  const realRoot = realOutputPath(root);
  if (!realRoot) return { conflict: "the checkout cannot be resolved" };
  const names = Object.keys(outputs).sort();
  const real: Record<string, string> = {};
  for (const name of names) {
    const resolved = realOutputPath(outputs[name]!);
    if (!resolved) return { conflict: `${name} names a directory that cannot be resolved` };
    real[name] = resolved;
  }
  for (const [index, name] of names.entries()) {
    if (overlaps(real[name]!, realRoot)) return { conflict: `${name} overlaps the checkout` };
    for (const other of names.slice(index + 1)) if (overlaps(real[name]!, real[other]!)) return { conflict: `${name} and ${other} name overlapping directories` };
  }
  return { root: realRoot, outputs: real };
}

export function outputConflict(root: string, outputs: Record<string, string>): string | null {
  const resolved = resolveOutputs(root, outputs);
  return "conflict" in resolved ? resolved.conflict : null;
}

/** Where each entry lands here, after every path and parent has been checked,
 * against this machine's files and against every other entry of the return. */
export function returnPlan(entries: TarEntry[], checkout: string, declared: Record<string, string>): { target: string; body: Buffer }[] {
  // Every destination is planned under the resolved roots, so a link on the
  // way to a root cannot carry a write past the overlap check.
  const resolved = resolveOutputs(checkout, declared);
  if ("conflict" in resolved) throw new Error(`refused: ${resolved.conflict}`);
  const { root, outputs } = resolved;
  const plan: { target: string; body: Buffer; base: string }[] = [];
  for (const entry of entries) {
    const segments = entry.name.split("/");
    if (path.isAbsolute(entry.name) || entry.name.includes("\\") || segments.some(segment => segment === ".." || segment === "." || segment === "")) throw new Error(`refused entry name ${JSON.stringify(entry.name.slice(0, 120))}`);
    let base: string, rest: string[];
    if (segments[0] === "tree" && (segments[1] === "evidence" || segments[1] === ".artifacts") && segments.length > 2) { base = root; rest = segments.slice(1); }
    else if (segments[0] === "out" && segments[1] && Object.hasOwn(outputs, segments[1]) && segments.length > 2) { base = outputs[segments[1]]!; rest = segments.slice(2); }
    else throw new Error(`refused entry outside the output roots: ${entry.name.slice(0, 120)}`);
    plan.push({ target: path.join(base, ...rest), body: entry.body, base });
  }
  const targets = new Set<string>();
  for (const { target } of plan) {
    if (targets.has(target)) throw new Error(`refused: two entries write ${path.basename(target)}`);
    targets.add(target);
  }
  for (const { target, base } of plan) {
    for (let dir = path.dirname(target); dir.length > base.length && dir.startsWith(base); dir = path.dirname(dir)) {
      if (targets.has(dir)) throw new Error(`refused: ${path.relative(base, dir)} is both a file and a directory in the return`);
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error(`refused: ${path.relative(base, dir)} exists here as something other than a directory`);
    }
    const stat = fs.lstatSync(base, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("refused: an output root is not a directory");
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error(`refused: ${path.basename(target)} exists here as something other than a file`);
  }
  return plan.map(({ target, body }) => ({ target, body }));
}

/** Writes every file beside its target first; only when all are written are
 * they renamed into place. A failure before that removes what was staged and
 * the directories it made; a failed rename puts back what it replaced. */
export function applyReturn(plan: { target: string; body: Buffer }[]): void {
  const suffix = `.gate-runner-${process.pid}-${randomBytes(4).toString("hex")}`;
  const made: string[] = [], staged: { target: string; next: string; backup: string | null }[] = [];
  const rollback = () => {
    for (const { next, backup } of staged) { fs.rmSync(next, { force: true }); if (backup) fs.rmSync(backup, { force: true }); }
    for (const dir of made.reverse()) { try { fs.rmdirSync(dir); } catch { /* not empty or gone */ } }
  };
  try {
    for (const { target, body } of plan) {
      const missing: string[] = [];
      for (let dir = path.dirname(target); !fs.existsSync(dir); dir = path.dirname(dir)) missing.unshift(dir);
      for (const dir of missing) { fs.mkdirSync(dir); made.push(dir); }
      const next = `${target}${suffix}`;
      fs.writeFileSync(next, body, { mode: 0o644, flag: "wx" });
      const item = { target, next, backup: null as string | null };
      staged.push(item);
      if (fs.existsSync(target)) { item.backup = `${target}${suffix}.old`; fs.linkSync(target, item.backup); }
    }
  } catch (error) {
    rollback();
    throw error;
  }
  const done: typeof staged = [];
  try {
    for (const item of staged) { fs.renameSync(item.next, item.target); done.push(item); }
  } catch (error) {
    for (const { target, backup } of done.reverse()) { if (backup) fs.renameSync(backup, target); else fs.rmSync(target, { force: true }); }
    for (const item of done) item.backup = null;
    rollback();
    throw error;
  }
  for (const { backup } of staged) if (backup) fs.rmSync(backup, { force: true });
}

// ---------------------------------------------------------------- the decision log

/** Why a stop ended this command: what it interrupted, how far a scan had
 * come against which budget, and whether a caller's own deadline had come. */
export function cancellationReason(signal: NodeJS.Signals, step: string, scan: ScanProgress, now = Date.now(), chain = callers()): string {
  const due = expired(bounds(chain, "/proc", now), now);
  const progress = step === "the privacy scan" && scan.startedAt !== undefined && scan.budget
    ? ` after ${Math.round((now - scan.startedAt) / 1000)} s of its ${Math.round(scan.budget.ms / 1000)} s budget (${scan.budget.source})` : "";
  return `${signal} reached this command during ${step}${progress}; ${due ? `the ${due.label} deadline had come` : "no caller's deadline had come"} (callers: ${describe(chain)})`;
}

export function logDecision(env: Env, decision: "remote" | "here" | "ineligible" | "cancelled" | "no-verdict", reason: string, shape: string, kind: string, now = new Date()): void {
  try {
    const dir = cacheDirectory(env);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "runner-decisions.log");
    fs.appendFileSync(file, `${now.toISOString()}\t${decision}\t${redact(reason).replace(/[\t\n]+/g, " ")}\t${shape}\t${kind}\n`);
    if ((fs.statSync(file).size) > 4 * 1024 * 1024) {
      const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-DECISION_LINES);
      const next = `${file}.${process.pid}.next`;
      fs.writeFileSync(next, `${lines.join("\n")}\n`);
      fs.renameSync(next, file);
    }
  } catch { /* the log is a measurement, never a gate */ }
}

// ---------------------------------------------------------------- main

const say = (line: string) => { try { fs.writeSync(2, `${line}\n`); } catch { /* the caller went away */ } };
const write = (fd: number, bytes: Buffer) => { try { fs.writeSync(fd, bytes); } catch { /* the caller went away */ } };

interface Session { child: ChildProcess; started: boolean; ended: Control | null; startedAt: number }

async function remoteRun(alias: string, env: Env, id: string, treeId: string, onSession: (child: ChildProcess) => void): Promise<{ started: boolean; end: Control | null; setup: Control | null; sshCode: number | null; seconds: number }> {
  const nonce = randomBytes(32).toString("hex");
  const command = `~/.bun/bin/bun ~/runs/${id}/serve.ts run ~/runs/${id}`;
  // LogLevel=QUIET: ssh's own lines (a lost connection names the host) would
  // reach the caller mixed into the command's standard error.
  const child = spawn(sshCommand(env), sshArgs(alias, command, ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "LogLevel=QUIET"]), { stdio: ["pipe", "pipe", "pipe"], env: process.env });
  onSession(child);
  const session: Session = { child, started: false, ended: null, startedAt: Date.now() };
  let setup: Control | null = null;
  const held: Buffer[] = [];
  child.stdin!.on("error", () => { /* the session ended */ });
  // The push budget travels with the nonce, measured as the session opens.
  const remaining = env.LLV_GATE_PUSH_DEADLINE ? Math.floor(Number(env.LLV_GATE_PUSH_DEADLINE) - Date.now()) : NaN;
  child.stdin!.write(`${nonce} ${Number.isFinite(remaining) ? Math.max(0, remaining) : "-"}\n`);
  const demux = new Demux(nonce, bytes => { if (session.started) write(2, bytes); }, record => {
    if (!record) return;
    if (record.kind === "started" && !session.started) {
      session.started = true; session.startedAt = Date.now();
      // Only the authenticated start transitions a recorded wait to running.
      // Keep reading through the end record even if the marker is unavailable.
      if (env.LLV_GATE_WAIT_STARTED) {
        try { fs.writeFileSync(env.LLV_GATE_WAIT_STARTED, "running\n", { flag: "wx" }); }
        catch { say("gate-runner: could not mark the recording as running"); }
      }
      say(`gate-runner: running on the gate runner (run ${id}, tree ${treeId.slice(0, 12)})`);
      for (const bytes of held.splice(0)) write(1, bytes);
    } else if (record.kind === "setup-failed" && !session.started) setup = record;
    else if ((record.kind === "end" || record.kind === "no-verdict") && session.started && !session.ended) session.ended = record;
  });
  child.stdout!.on("data", (chunk: Buffer) => { if (session.started) write(1, chunk); else held.push(chunk); });
  child.stderr!.on("data", (chunk: Buffer) => demux.push(chunk));
  const code = await new Promise<number | null>(resolve => child.on("close", exit => resolve(exit)));
  demux.end();
  child.stdin!.end();
  return { started: session.started, end: session.ended, setup, sshCode: code, seconds: Math.round((Date.now() - session.startedAt) / 1000) };
}

/** Tests shorten the wait for `serve.ts remove`; nothing else sets it. */
const removeTimeout = (env: Env) => Math.min(60_000, Number(env.LLV_GATE_RUNNER_REMOVE_TIMEOUT_MS) || 60_000);

function sshSync(env: Env, alias: string, command: string, timeout: number, input?: Buffer) {
  return spawnSync(sshCommand(env), sshArgs(alias, command), { input, timeout, maxBuffer: MAX_RETURN_BYTES + 1024 * 1024, env: process.env });
}

async function main(argv: string[]): Promise<number> {
  const env = process.env;
  try { configuredGateLockDirectory(env.LLV_GATE_LOCK_DIR); }
  catch (error) { say(`gate-runner: ${(error as Error).message}`); return 2; }
  const cwd = process.cwd();
  const wrapper = path.join(path.dirname(import.meta.dir), "gate-slot.sh");
  let shapeName = "-", kind = "-", routable = false;
  const here = (reason: string | null, decision: "here" | "ineligible"): number => {
    // Once the command is one the runner takes, remoteOnly keeps it off this
    // machine: the runner's refusal is no verdict, never a local run.
    if (routable && remoteOnly(env)) {
      logDecision(env, "no-verdict", reason ?? "", shapeName, kind);
      say(`gate-runner: no verdict: remote-runner-unavailable: ${redact(reason ?? "the runner did not take the command")}; remoteOnly keeps it off this machine`);
      return NO_VERDICT_EXIT;
    }
    logDecision(env, decision, reason ?? "", shapeName, kind);
    if (reason && decision === "here") say(`gate-runner: running here: ${redact(reason)}`);
    if (env.LLV_GATE_RUNNER_DECISION) { fs.writeFileSync(env.LLV_GATE_RUNNER_DECISION, "here\n"); return 0; }
    const result = spawnSync("/bin/bash", [wrapper, ...argv], { stdio: "inherit", env: asProcessEnv({ ...env, LLV_GATE_RUNNER: "off" }) });
    return result.status ?? 128 + 15;
  };
  if (!argv.length) return here(null, "ineligible");
  if (env.NODE_ENV === "test" && !env.LLV_GATE_WAIT_STARTED) return here("inside a test run", "ineligible");
  const target = resolveTarget(env);
  if (!target) return here("no runner configured", "ineligible");
  if ("off" in target) return here(target.off, "ineligible");
  const tree = findTree(cwd);
  if (refused(tree)) return here(tree.reason, "ineligible");
  kind = tree.kind;
  const shape = shapeOf(argv, tree, cwd);
  if (refused(shape)) return here(shape.reason, "ineligible");
  shapeName = shape.name; routable = true;
  const mapped = mapArguments(argv, tree.root, cwd);
  if (refused(mapped)) return here(mapped.reason, "ineligible");
  const remoteEnv = remoteEnvironment(env, tree.root, cwd);
  if (refused(remoteEnv)) return here(remoteEnv.reason, "ineligible");

  const status = health(env, target.alias);
  if (!status.healthy) return here(`the runner is unavailable: ${status.reason}`, "here");

  // Fresh load, independent of the health cache, before capture or dispatch.
  const load = sshProbe(env, target.alias, LOAD_PROBE);
  if (!load.ok) return here(`the runner is unavailable: ${load.reason}`, "here");
  const saturated = saturationReason(parseLoad(load.stdout), () => localAdmission(env));
  if (saturated) return here(saturated, "here");

  const scratch = fs.mkdtempSync(path.join(env.TMPDIR && fs.existsSync(env.TMPDIR) ? env.TMPDIR : "/tmp", "gate-runner-"));
  const id = randomBytes(6).toString("hex");
  let session: ChildProcess | null = null, uploaded = false, cancelled: NodeJS.Signals | null = null, phase: "prepare" | "run" | "outputs" = "prepare";
  let settle: ((code: number) => void) | null = null;
  // What the command was doing when a stop arrived, for the decision log.
  let step = "capture";
  const scan: ScanProgress = {};
  /** Null once the runner confirmed the run is gone (or nothing was uploaded);
   * otherwise why not. The run's directory and lease then stay there, and the
   * runner's sweep removes them once the lease is 30 minutes old. */
  const remove = (): string | null => {
    if (!uploaded) return null;
    const result = sshSync(env, target.alias, `~/.bun/bin/bun ~/runs/${id}/serve.ts remove ~/runs/${id}`, removeTimeout(env));
    if (result.status === 0) return null;
    const cause = result.status === null ? "it did not finish in time" : `it exited ${result.status}`;
    markUnhealthy(env, "cleanup on the runner failed");
    say(`gate-runner: cleanup on the runner was not confirmed (${cause}); run ${id} stays there until the runner's sweep removes it`);
    return cause;
  };
  const admission = new AbortController();
  const cancel = (signal: NodeJS.Signals) => {
    if (cancelled) return;
    cancelled = signal;
    noteClientStop(signal);
    admission.abort();
    logDecision(env, "cancelled", cancellationReason(signal, step, scan), shapeName, kind);
    const code = signal === "SIGINT" ? 130 : 143;
    if (phase === "run" && session) {
      // The session's end makes `serve.ts run` stop both units; `remove`
      // confirms that session process has exited and both units are
      // inactive, whether the run was in setup or in its command.
      session.stdin?.end();
      session.kill("SIGTERM");
      const cleanup = remove();
      fs.rmSync(scratch, { recursive: true, force: true });
      if (cleanup) {
        say("gate-runner: no verdict: cancellation was not confirmed on the runner");
        markUnhealthy(env, "cancellation was not confirmed");
        settle?.(75); return;
      }
      settle?.(code); return;
    }
    remove(); fs.rmSync(scratch, { recursive: true, force: true });
    settle?.(code);
  };
  // A cancelled run's code is never a pass, so a failed cleanup there only
  // marks the runner and says so.
  const outcome = new Promise<number>(resolve => { settle = resolve; });
  process.on("SIGTERM", () => cancel("SIGTERM"));
  process.on("SIGINT", () => cancel("SIGINT"));

  const work = (async (): Promise<number> => {
    let shipment: Shipment;
    try { shipment = ship(tree, scratch, status.main); }
    catch (error) { return here(`capturing the tree failed: ${(error as Error).message}`, "here"); }
    if (cancelled) return -1;
    step = "the privacy scan";
    const verdict = await privacy(tree, shipment, env, admission.signal, scan);
    if (cancelled) return -1;
    step = "the upload";
    if (!verdict.ok) return here(verdict.unfinished ? `the privacy scan did not finish: ${verdict.line}` : `the privacy scan refused the tree: ${verdict.line}`, "here");
    const manifest = {
      version: 1, id, kind: tree.kind, tree: shipment.tree,
      ...(tree.kind === "git" ? { head: shipment.head, base: shipment.base } : { parent: shipment.parent }),
      argv: mapped, cwd: path.relative(tree.root, fs.realpathSync(cwd)) || ".", shape: shape.name,
      env: remoteEnv.env, outputs: Object.keys(remoteEnv.outputs).sort(),
      chrome: !!env.CHROME_BIN,
    };
    const upload = path.join(scratch, "upload");
    fs.mkdirSync(upload);
    fs.writeFileSync(path.join(upload, "manifest.json"), JSON.stringify(manifest));
    fs.renameSync(shipment.bundle, path.join(upload, "run.bundle"));
    fs.copyFileSync(path.join(import.meta.dir, "serve.ts"), path.join(upload, "serve.ts"));
    const archive = spawnSync("tar", ["-cf", "-", "-C", upload, "manifest.json", "run.bundle", "serve.ts"], { maxBuffer: 1024 * 1024 * 1024 });
    if (archive.status !== 0) return here("packing the upload failed", "here");
    uploaded = true;
    const sent = sshSync(env, target.alias, `mkdir -p ~/runs/${id} && tar -xf - -C ~/runs/${id}`, 120_000, archive.stdout);
    if (cancelled) return -1;
    if (sent.status !== 0) {
      markUnhealthy(env, "the upload failed");
      remove();
      return here(`upload failed: ssh exited ${sent.status ?? "on timeout"}`, "here");
    }
    phase = "run"; step = "the remote run";
    const result = await remoteRun(target.alias, env, id, shipment.tree, child => { session = child; });
    if (cancelled) return -1;
    if (!result.started) {
      markUnhealthy(env, "a run failed before it started");
      remove();
      const setup = result.setup as Extract<Control, { kind: "setup-failed" }> | null;
      return here(setup ? `${setup.step} failed: ${setup.detail}` : `the runner session failed before the command started (ssh exited ${result.sshCode})`, "here");
    }
    if (result.end?.kind === "no-verdict") {
      markUnhealthy(env, "a run gave no verdict");
      remove();
      say(`gate-runner: no verdict: ${redact(result.end.reason)}; nothing was judged`);
      logDecision(env, "remote", "no verdict", shapeName, kind);
      return 75;
    }
    const end = result.end as Extract<Control, { kind: "end" }> | null;
    if (!end || end.tree !== shipment.tree) {
      markUnhealthy(env, "a run lost its verdict");
      remove();
      say(`gate-runner: no verdict: the connection to the runner was lost after ${result.seconds} s; nothing was judged`);
      logDecision(env, "remote", "no verdict", shapeName, kind);
      return 75;
    }
    if (shape.driver) {
      phase = "outputs"; step = "the return of outputs";
      const returned = returnOutputs(env, target.alias, id, tree.root, remoteEnv.outputs);
      if (returned) {
        markUnhealthy(env, "outputs were not returned");
        remove();
        say(`gate-runner: no verdict: outputs were not returned (${redact(returned)})`);
        logDecision(env, "remote", "outputs refused", shapeName, kind);
        return 75;
      }
    }
    // A pass is reported only once the runner confirmed the run is gone; a
    // failing code stays decisive either way.
    const cleanup = remove();
    if (cleanup && end.code === 0) {
      say(`gate-runner: no verdict: the run passed, but its cleanup on the runner was not confirmed (${cleanup})`);
      logDecision(env, "remote", "exit 0, cleanup not confirmed", shapeName, kind);
      return 75;
    }
    logDecision(env, "remote", `exit ${end.code}${cleanup ? ", cleanup not confirmed" : ""}`, shapeName, kind);
    return end.code;
  })();
  const code = await Promise.race([work.then(value => value < 0 ? outcome : value), outcome]);
  fs.rmSync(scratch, { recursive: true, force: true });
  return code;
}

/** Fetches, checks and writes the driver's outputs; returns a refusal or null. */
function returnOutputs(env: Env, alias: string, id: string, root: string, outputs: Record<string, string>): string | null {
  const result = sshSync(env, alias, `~/.bun/bin/bun ~/runs/${id}/serve.ts pack-outputs ~/runs/${id}`, 300_000);
  const limit = returnLimit(env);
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ENOBUFS") return `the outputs exceed ${limit} bytes`;
  if (result.status !== 0) return `pack-outputs exited ${result.status ?? "on timeout"}`;
  const data = result.stdout as Buffer;
  if (data.length > limit) return `the outputs exceed ${limit} bytes`;
  try {
    const plan = returnPlan(readUstar(data), root, outputs);
    applyReturn(plan);
    const deleted = /^deleted (.*)$/m.exec(String(result.stderr ?? ""));
    if (deleted) say(`gate-runner: the run deleted output files, not propagated here: ${deleted[1]!.slice(0, 300)}`);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
