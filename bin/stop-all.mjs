/* `delegatus stop --all`, and the app menu's «Stop Delegatus», which starts
   this file detached (src/lib/stopAll.ts).

   Agent hosts start detached so that they outlive a Viewer restart, which
   left a stopped launcher with agent hosts running under PPID 1 and nothing
   that would stop them. This stops what Delegatus recorded starting, from the
   records alone:

   1. The launcher named by each launcher record written in this boot, while
      its start identity still matches. It stops its Viewer and runtime host
      the way Ctrl-C does. A recorded Viewer or runtime host still running
      after that, or left by a launcher that is gone, is stopped when its
      start identity matches and its own environment carries this install's
      runtime-host socket, the proof launcher-adoption.mjs takes over by.
   2. Every agent host the agent registry records (structured hosts, their
      signal sandbox, survivors of an earlier partial stop, tmux-pane agents)
      whose boot epoch, pid and start identity all still match, with the
      processes under it.

   Linux start identities count clock ticks from boot, and a record left by a
   crash or a power loss outlives the boot that wrote it, so the boot is
   checked before any pid is read: a record from an earlier boot names
   nothing, and one from another pid namespace (an agent's signal sandbox
   running this command) cannot be checked from here. Nothing is chosen by
   name, pattern or port. A recorded pid whose identity no longer matches is
   gone; a live pid recorded without an identity, or whose identity cannot be
   read, is reported as not proven and left alone.
   The registry is only read: after a stop it describes processes that are
   gone, which is what a reboot leaves, and the next start settles it the same
   way. Linux and macOS; elsewhere the command says what it could not do. */
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

import { darwinKernelIdentity } from "./darwin-process-identity.mjs";
import { childStopGraceMs, FULL_STOP_TIMEOUT_MS } from "./launcher-deadline.mjs";
import { matchingProcess } from "./launcher-adoption.mjs";
import { currentBootEpoch, readStartIdentity } from "./self-update-supervisor.mjs";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @typedef {{ pid: number, startIdentity: string | null, bootEpoch: string | null, kind: string, session: string | null }} RecordedProcess
 * @typedef {{ pid: number, kind: string, session: string | null, under: number }} HostOutcome
 * @typedef {{ platform: string, supported: boolean,
 *   launchers: Array<{ state: "stopped" | "killed" | "survived" | "unreadable" | "earlier-boot" | "not-proven", pid?: number, detail?: string,
 *     reason?: "other-pid-namespace" | "unverifiable" }>,
 *   services: Array<{ role: "web" | "runtimeHost", pid: number, state: "stopped" | "survived" | "not-proven" }>,
 *   registry: { state: "read" | "missing" | "unreadable", detail?: string },
 *   stopped: HostOutcome[], gone: number,
 *   notProven: Array<RecordedProcess & { reason: "no-recorded-identity" | "unverifiable" | "other-pid-namespace" | "own-process-chain" | "unsupported-platform" }>,
 *   survived: HostOutcome[] }} StopReport
 */

function linuxStat(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return null;
  }
}
const running = (fields) => fields !== null && fields[0] !== "Z" && fields[0] !== "X";

/* Identities in the formats their writers record: `identity` as the agent
   registry does (src/lib/proc), `launcherIdentity` as the launcher record does
   (readStartIdentity), `bootEpoch` as src/lib/processIdentity.ts does.
   `bootTimeMs` dates a launcher record written before records carried a boot
   epoch; `ownsInstall` is launcher-adoption.mjs's proof that a recorded
   Viewer or runtime host serves this install. */
const linuxProbe = {
  identity(pid) {
    const fields = linuxStat(pid);
    return running(fields) ? `${pid}:${fields[19]}` : null;
  },
  launcherIdentity(pid) {
    const fields = linuxStat(pid);
    return running(fields) ? fields[19] : null;
  },
  bootEpoch: () => currentBootEpoch("linux"),
  /** Whether a process sits in a unit's cgroup; an unreadable live one may. */
  inUnit(pid, unit) {
    try { return readFileSync(`/proc/${pid}/cgroup`, "utf8").split(/[/\n]/).includes(unit); }
    catch { return running(linuxStat(pid)); }
  },
  bootTimeMs() {
    try {
      const match = /^btime\s+(\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
      return match ? Number(match[1]) * 1_000 : null;
    } catch {
      return null;
    }
  },
  ownsInstall: (pid, startIdentity, socket) => matchingProcess({ pid, startIdentity }, socket),
  /** pid → { ppid, pgid } of every running process. */
  table() {
    const rows = new Map();
    let entries = [];
    try { entries = readdirSync("/proc"); } catch { return rows; }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const fields = linuxStat(Number(entry));
      if (running(fields)) rows.set(Number(entry), { ppid: Number(fields[1]), pgid: Number(fields[2]), identity: `${entry}:${fields[19]}` });
    }
    return rows;
  },
};

const darwinProbe = {
  identity: (pid) => darwinKernelIdentity(pid),
  launcherIdentity: (pid) => readStartIdentity(pid, "darwin"),
  bootEpoch: () => currentBootEpoch("darwin"),
  bootTimeMs() {
    const match = /^darwin:(\d+):(\d+)$/.exec(currentBootEpoch("darwin") ?? "");
    return match ? Number(match[1]) * 1_000 + Math.floor(Number(match[2]) / 1_000) : null;
  },
  ownsInstall: (pid, startIdentity, socket) => matchingProcess({ pid, startIdentity }, socket),
  table() {
    const rows = new Map();
    const result = spawnSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], { encoding: "utf8", timeout: 5_000, maxBuffer: 16 * 1024 * 1024 });
    for (const line of String(result.stdout ?? "").split("\n")) {
      const [pid, ppid, pgid, stat] = line.trim().split(/\s+/);
      if (!pid || stat?.startsWith("Z")) continue;
      rows.set(Number(pid), { ppid: Number(ppid), pgid: Number(pgid) });
    }
    return rows;
  },
};

/** The process probe for a platform, or null where none exists. */
export function processProbe(platform = process.platform) {
  return platform === "linux" ? linuxProbe : platform === "darwin" ? darwinProbe : null;
}

/** A record file this user wrote, with the time it was last written. */
function readOwnJson(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
    throw new Error("the record is not a regular file of this user");
  }
  return { record: JSON.parse(readFileSync(file, "utf8")), writtenMs: stat.mtimeMs };
}

/* The boot part of an epoch: Linux epochs also name the pid namespace. */
const bootOf = (epoch) => epoch.replace(/:pidns:.*$/, "");

/** Whether a recorded epoch names this boot and pid namespace.
    @returns {"this" | "earlier-boot" | "other-pid-namespace" | "unverifiable"} */
function epochVerdict(recorded, current) {
  if (!current) return "unverifiable";
  if (bootOf(recorded) !== bootOf(current)) return "earlier-boot";
  return recorded === current ? "this" : "other-pid-namespace";
}

/**
 * The registry's recorded process custody, read-only.
 * @returns {Promise<{ state: "read" | "missing" | "unreadable", entries: any[], setups?: any[], detail?: string }>}
 */
export async function readRegistryEntries(stateDirectory, includeSetups = false) {
  const json = join(stateDirectory, "agent-registry.json");
  let file = join(stateDirectory, "agent-registry.sqlite");
  try {
    let backend;
    try { backend = readOwnJson(join(stateDirectory, "agent-registry.backend.json")).record; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (backend !== undefined) {
      if (backend?.schemaVersion !== 1 || !["off", "dual-write", "read", "sqlite"].includes(backend.mode)) {
        throw new Error("the agent registry backend descriptor is invalid");
      }
      if (backend.mode !== "off") {
        const name = backend.sqliteFile;
        if (typeof name !== "string" || !name || name !== basename(name) || name === "." || name === "..") {
          throw new Error("the agent registry backend does not name a local SQLite file");
        }
        file = join(stateDirectory, name);
      }
    }
    const jsonExists = existsSync(json);
    const sqliteExists = existsSync(file);
    if (backend?.mode === "off" || backend?.mode === "dual-write" || backend === undefined && jsonExists && !sqliteExists) {
      const { record } = readOwnJson(json);
      if (!record?.entries || typeof record.entries !== "object" || Array.isArray(record.entries)) {
        throw new Error("the JSON agent registry has no entries collection");
      }
      const entries = Object.values(record.entries);
      const setups = includeSetups ? Object.values(record.receipts ?? {})
        .filter(receipt => receipt?.hostSetup && receipt.hostSetup.cleanupConfirmed !== true) : undefined;
      return { state: "read", entries, setups };
    }
    if (backend === undefined && jsonExists && sqliteExists) throw new Error("the agent registry backend is unpublished");
    if (!sqliteExists) {
      if (backend !== undefined) throw new Error("the recorded SQLite registry is unavailable");
      return { state: "missing", entries: [] };
    }
  } catch (error) {
    return { state: "unreadable", entries: [], detail: error.message };
  }
  let Database;
  try { ({ Database } = await import(`bun:${"sqlite"}`)); }
  catch { return { state: "unreadable", entries: [], detail: "reading the agent registry needs Bun" }; }
  let db;
  try {
    db = new Database(file, { readonly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    const rows = db.query(`SELECT value_json FROM registry_rows WHERE collection = 'entries' AND (
      json_type(value_json, '$.structuredHost') = 'object'
      OR json_type(value_json, '$.hostExitProcess') = 'object'
      OR json_type(value_json, '$.structuredTerminationSurvivors') = 'array'
      OR json_extract(value_json, '$.host.kind') = 'tmux'
    ) ORDER BY row_order`).all();
    const entries = rows.map(row => JSON.parse(row.value_json));
    const setups = includeSetups ? db.query(`SELECT value_json FROM registry_rows WHERE collection = 'receipts'
      AND json_type(value_json, '$.hostSetup') = 'object'
      AND json_extract(value_json, '$.hostSetup.cleanupConfirmed') IS NOT 1`).all().map(row => JSON.parse(row.value_json)) : undefined;
    return { state: "read", entries, setups };
  } catch (error) {
    return { state: "unreadable", entries: [], detail: error instanceof Error ? error.message : String(error) };
  } finally {
    try { db?.close(); } catch { /* read-only */ }
  }
}

function writerFor(stateDirectory, identity) {
  if (!identity?.startIdentity || !identity.bootEpoch) return null;
  const key = createHash("sha256").update(JSON.stringify([identity.pid, identity.startIdentity, identity.bootEpoch])).digest("hex");
  try { return readOwnJson(join(stateDirectory, "host-exits", `${key}.writer.json`)).record; }
  catch { return null; }
}

/** Every process identity a registry entry records as started by Delegatus.
    @param {any[]} entries
    @param {string} [stateDirectory] Includes the durable native wait owner.
    @returns {RecordedProcess[]} */
export function registryTargets(entries, stateDirectory) {
  /** @type {RecordedProcess[]} */
  const targets = [];
  const seen = new Set();
  const add = (identity, kind, entry) => {
    if (!identity || !Number.isSafeInteger(identity.pid) || identity.pid <= 1) return;
    const key = `${identity.pid}/${identity.startIdentity ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    const session = entry?.key && typeof entry.key.engine === "string" && typeof entry.key.sessionId === "string"
      ? `${entry.key.engine} ${entry.key.sessionId}` : null;
    targets.push({ pid: identity.pid, startIdentity: typeof identity.startIdentity === "string" ? identity.startIdentity : null,
      bootEpoch: typeof identity.bootEpoch === "string" ? identity.bootEpoch : null, kind, session });
  };
  for (const entry of entries) {
    const host = entry?.structuredHost;
    for (const native of [host?.process, host?.exitProcess, entry?.hostExitProcess]) {
      if (!native) continue;
      add(native, typeof host?.kind === "string" ? host.kind : "structured-host", entry);
      if (stateDirectory) add(writerFor(stateDirectory, native), "transport-helper", entry);
    }
    for (const helper of Array.isArray(host?.supportProcesses) ? host.supportProcesses : []) add(helper, "transport-helper", entry);
    const domain = host?.signalDomain;
    if (domain && domain.retired !== true) {
      for (const role of ["monitor", "bubblewrap", "init", "native"]) add(domain[role], "signal-sandbox", entry);
    }
    for (const survivor of Array.isArray(entry?.structuredTerminationSurvivors) ? entry.structuredTerminationSurvivors : []) {
      add(survivor, "survivor", entry);
    }
    if (entry?.host?.kind === "tmux" && entry.host.agent) add(entry.host.agent, "tmux-agent", entry);
  }
  return targets;
}

/* The pids above this process: a stop never reaches its own chain. */
function ownChain(table) {
  const chain = new Set([process.pid]);
  let pid = process.pid;
  for (let depth = 0; depth < 64; depth++) {
    pid = table.get(pid)?.ppid;
    if (!Number.isInteger(pid) || pid <= 1 || chain.has(pid)) break;
    chain.add(pid);
  }
  return chain;
}

/* A verified root and what runs under it: its descendants, and members of
   the process group it leads (most MCP children start groups of their own,
   and a reparented grandchild is no descendant). Captured before any signal,
   each with the identity it has now. */
function captureTree(root, table, probe, chain) {
  const children = new Map();
  for (const [pid, row] of table) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(pid);
  }
  const pids = new Set([root.pid]);
  const queue = [root.pid];
  while (queue.length) {
    for (const child of children.get(queue.shift()) ?? []) {
      if (!pids.has(child)) { pids.add(child); queue.push(child); }
    }
  }
  if (table.get(root.pid)?.pgid === root.pid) {
    for (const [pid, row] of table) if (row.pgid === root.pid) pids.add(pid);
  }
  const members = [root];
  for (const pid of pids) {
    if (pid === root.pid || chain.has(pid)) continue;
    const identity = probe.identity(pid);
    const observed = table.get(pid)?.identity;
    if (identity && (!observed || observed === identity)) members.push({ pid, identity });
  }
  return members;
}

async function until(done, ms, pollMs, sleep) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (done()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(pollMs);
  }
}

/* SIGTERM, then SIGKILL after the grace, each sent only to a member whose
   identity still matches one step before the signal. A refused signal
   (EPERM) leaves its member among the survivors. `signalled` holds the pids
   SIGTERM reached: a member that exited, or whose pid went to another
   process, after it was captured is in neither set. */
async function terminate(members, probe, options) {
  const live = () => members.filter((member) => probe.identity(member.pid) === member.identity);
  const send = (value) => {
    const signalled = [];
    for (const member of members) {
      if (probe.identity(member.pid) !== member.identity) continue;
      try { options.signal(member.pid, value); signalled.push(member.pid); } catch { /* read back below */ }
    }
    return signalled;
  };
  if (options.refresh) await options.refresh();
  const signalled = new Set(send("SIGTERM"));
  if (await until(() => live().length === 0, options.graceMs, options.pollMs, options.sleep)) return { signalled, survivors: [] };
  if (options.refresh) await options.refresh();
  send("SIGKILL");
  await until(() => live().length === 0, options.killMs, options.pollMs, options.sleep);
  return { signalled, survivors: live() };
}

/* Every launcher record in the state directory: each install sharing it
   (a global install and a `bunx` cache are two) keeps its own. */
function launcherRecords(stateDirectory) {
  const directory = join(stateDirectory, "self-update");
  let names = [];
  try { names = readdirSync(directory).filter((name) => /^launcher-[^/\\]+\.json$/.test(name)).sort(); }
  catch { return []; }
  return names.map((name) => {
    try { return { file: name, ...readOwnJson(join(directory, name)) }; }
    catch (error) { return { file: name, error: error instanceof Error ? error.message : String(error) }; }
  });
}

/* The boot a launcher record was written in: its recorded epoch, or for a
   record from a launcher that predates the field, whether the file was last
   written after this boot began. Every launcher rewrites its record at each
   state change, so a record a live launcher of this boot owns is younger
   than the boot. */
function recordVerdict(record, writtenMs, probe, bootEpoch) {
  const recorded = record?.launcher?.bootEpoch;
  if (typeof recorded === "string" && recorded) return epochVerdict(recorded, bootEpoch);
  const bootTime = probe.bootTimeMs();
  if (bootTime === null || !Number.isFinite(writtenMs)) return "unverifiable";
  return writtenMs < bootTime ? "earlier-boot" : "this";
}

const recordedProcess = (entry) => entry && Number.isSafeInteger(entry.pid) && entry.pid > 1 && typeof entry.startIdentity === "string" && entry.startIdentity
  ? { pid: entry.pid, startIdentity: entry.startIdentity } : null;

function claimOwner(entry) {
  const prefix = "structured-host:";
  if (typeof entry.claimOwner !== "string" || !entry.claimOwner.startsWith(prefix)) return null;
  try { return JSON.parse(entry.claimOwner.slice(prefix.length)); } catch { return null; }
}

// A setup receipt can repeat a native waiter as a generic survivor. Keep
// its more specific role across registry rows and both shutdown snapshots.
function retainMember(members, id, member) {
  const prior = members.get(id);
  const recorded = member.recorded || prior?.recorded;
  members.set(id, { ...(!prior || member.helper || (member.root && !prior.helper) ? member : prior), recorded });
}

/* A setup receipt whose tree was never proven gone stays unverified forever in
   the registry, but it can only name processes of the boot it ran in. It is
   unverified here only while something it records (its roots, the survivors
   captured at cleanup, its admission owner) can still exist in this boot. An
   identity without a boot, or a receipt naming none, is judged by when its
   setup started. */
function setupMayLiveThisBoot(receipt, probe, epoch) {
  const setup = receipt.hostSetup;
  const startedThisBoot = () => {
    const started = Date.parse(receipt.hostSetupStartedAt ?? receipt.createdAt);
    const bootTime = probe.bootTimeMs();
    return !(Number.isFinite(started) && bootTime !== null && started < bootTime);
  };
  const identities = [...(setup.processes ?? []), ...(setup.cleanupSurvivors ?? []),
    ...(receipt.admissionOwner ? [receipt.admissionOwner] : [])];
  if (!identities.length) return startedThisBoot();
  return identities.some(identity => typeof identity?.bootEpoch === "string" && identity.bootEpoch
    ? epochVerdict(identity.bootEpoch, epoch) !== "earlier-boot" : startedThisBoot());
}

const agentKey = entry => `${entry.key?.engine} ${entry.key?.sessionId}`;

// A kernel identity survives adoption. Bind the drain to the writer and
// launch generation too, including a setup sharing the same session.
function custodyVersions({ entries, setups }, released = new Set()) {
  const versions = new Map();
  for (const entry of entries) {
    const host = entry.structuredHost;
    const key = agentKey(entry);
    versions.set(key, JSON.stringify([entry.structuredHostOperationId, entry.claimEpoch, released.has(key) ? null : entry.claimOwner,
      host?.writerClaimEpoch, host?.installId, host?.process, host?.exitProcess, entry.hostExitProcess,
      host?.scope, host?.memory?.unit]));
  }
  for (const receipt of setups ?? []) {
    const key = receipt.key ? agentKey(receipt) : `${receipt.engine} ${receipt.launchId}`;
    versions.set(key, JSON.stringify([versions.get(key), receipt.launchId, receipt.admissionOwner, receipt.hostSetup]));
  }
  return versions;
}

/** Registry rows and unconfirmed launch setups in one shape. */
function custodyEntries({ entries, setups }, probe, epoch) {
  return [...entries, ...(setups ?? []).map(receipt => ({
    key: receipt.key ?? { engine: receipt.engine, sessionId: receipt.launchId },
    claimOwner: receipt.admissionOwner ? `structured-host:${JSON.stringify(receipt.admissionOwner)}` : null,
    structuredTerminationSurvivors: [...(receipt.hostSetup.processes ?? []), ...(receipt.hostSetup.cleanupSurvivors ?? [])],
    unverifiedSetup: (receipt.hostSetup.cleanupTreeUnverified === true
      || (receipt.hostSetup.execPermitGranted === true && !receipt.hostSetup.processes?.length))
      && setupMayLiveThisBoot(receipt, probe, epoch),
  }))];
}

/* Who holds an entry: `viewerClaim` for the stopping launcher's own Viewer,
   `competing` for another installation or another live Viewer. */
function entryCustody(entry, config, probe, epoch, table, ownsViewer = () => false) {
  const install = entry.structuredHost?.installId;
  const owner = claimOwner(entry);
  const ownerStatus = owner?.bootEpoch ? epochVerdict(owner.bootEpoch, epoch) : "unverifiable";
  const ownerIdentity = recordedProcess(owner) && probe.identity(owner.pid);
  const viewerClaim = ownerStatus === "this" && !!ownerIdentity && ownerIdentity === owner.startIdentity && ownsViewer(owner.pid);
  const liveClaim = owner && ownerStatus !== "earlier-boot" && !viewerClaim
    && (ownerStatus === "other-pid-namespace" || ownerIdentity === owner.startIdentity && !!ownerIdentity
      || (!ownerIdentity && table.has(owner.pid)));
  return { install, viewerClaim, competing: !!liveClaim || !!install && install !== config.installId };
}

/* The pids a drain of `agents` must not signal: every process recorded for an
   agent that is not provably this launcher's, and what runs under it. One can
   sit inside a captured tree, or be recorded by two sessions at once. Each
   process belongs to its nearest recorded ancestor, so an agent of this
   launcher started from inside a foreign one is still stopped. The earliest
   table that lists a process decides: once a parent exits, its children are
   reparented and the current table no longer says whose they were. */
function protectedProcesses(registry, agents, config, probe, tables) {
  const epoch = probe.bootEpoch();
  const table = tables.at(-1);
  const recorded = new Set([...agents.values()].flatMap(({ members }) =>
    [...members].filter(([, member]) => member.recorded).map(([id]) => id)));
  const entries = custodyEntries(registry, probe, epoch)
    .map(entry => ({ entry, key: agentKey(entry), custody: entryCustody(entry, config, probe, epoch, table) }));
  const competing = new Set(entries.filter(({ custody }) => custody.competing).map(({ key }) => key));
  const roots = new Set();
  for (const { entry, key, custody } of entries) {
    if (!competing.has(key) && custody.install) continue;
    for (const target of registryTargets([entry], config.stateDirectory)) {
      const verdict = target.bootEpoch ? epochVerdict(target.bootEpoch, epoch) : "unverifiable";
      const current = probe.identity(target.pid);
      if (["earlier-boot", "other-pid-namespace"].includes(verdict)
        || target.startIdentity && current && current !== target.startIdentity) continue;
      const id = `${target.pid}/${target.startIdentity}`;
      if (competing.has(key) || !recorded.has(id) && !agents.get(key)?.members.has(id)) roots.add(target.pid);
    }
  }
  const own = new Set([...recorded].map(id => Number(id.slice(0, id.indexOf("/")))).filter(pid => !roots.has(pid)));
  const result = new Set(roots);
  const judged = new Set();
  for (const rows of tables) {
    for (const pid of rows.keys()) {
      if (judged.has(pid)) continue;
      judged.add(pid);
      let at = pid;
      for (let depth = 0; at > 1 && depth < 64 && !own.has(at) && !roots.has(at); depth++) at = rows.get(at)?.ppid;
      // Without a recorded ancestor, the group it was started in says whose it is.
      if (!own.has(at) && (roots.has(at) || roots.has(rows.get(pid)?.pgid))) result.add(pid);
    }
  }
  return result;
}

function agentSnapshot(registry, config, probe, viewer, proven = new Map()) {
  const epoch = probe.bootEpoch();
  const table = probe.table();
  const chain = ownChain(table);
  const viewerPid = viewer?.startIdentity && probe.launcherIdentity(viewer.pid) === viewer.startIdentity ? viewer.pid : undefined;
  const ownsViewer = (pid) => {
    for (let depth = 0; pid > 1 && depth < 64; depth++, pid = table.get(pid)?.ppid) {
      if (pid === viewerPid) return true;
    }
    return false;
  };
  const agents = new Map();
  const excluded = new Set();
  for (const entry of custodyEntries(registry, probe, epoch)) {
    const key = agentKey(entry);
    const { install, viewerClaim, competing } = entryCustody(entry, config, probe, epoch, table, ownsViewer);
    if (competing) {
      excluded.add(key);
      continue;
    }
    const targets = registryTargets([entry], config.stateDirectory);
    const members = new Map();
    const owned = (!!install && install === config.installId) || viewerClaim;
    const prior = proven.get(key);
    let unverified = entry.unverifiedSetup === true;
    for (const target of targets) {
      const current = probe.identity(target.pid);
      const verdict = target.bootEpoch ? epochVerdict(target.bootEpoch, epoch) : "unverifiable";
      if (verdict === "earlier-boot" || (verdict === "this" && target.startIdentity && current !== target.startIdentity && current !== null)) continue;
      if (verdict === "other-pid-namespace" || (!current && table.has(target.pid))
        || (current && (verdict !== "this" || !target.startIdentity || chain.has(target.pid) || !table.has(process.pid)))) {
        unverified = true;
        continue;
      }
      if (!current) continue;
      const id = `${target.pid}/${target.startIdentity}`;
      if (!owned && !prior?.members.has(id) && !agents.get(key)?.members.has(id)
        && (!config.socketPath || !probe.ownsInstall(target.pid, probe.launcherIdentity(target.pid), config.socketPath))) {
        unverified = true;
        continue;
      }
      for (const member of captureTree({ pid: target.pid, identity: target.startIdentity }, table, probe, chain)) {
        const id = `${member.pid}/${member.identity}`;
        const root = member.pid === target.pid && target.kind !== "transport-helper" && target.kind !== "signal-sandbox";
        const helper = member.pid === target.pid && target.kind === "transport-helper";
        retainMember(members, id, { ...member, root, helper, recorded: member.pid === target.pid });
      }
    }
    const host = entry.structuredHost;
    const hostEpoch = (host?.process ?? host?.exitProcess)?.bootEpoch;
    let scope = host?.scope ?? (host?.memory?.unit ? { unit: host.memory.unit, bootEpoch: hostEpoch } : null);
    if (scope && ((!owned && !prior?.scope) || typeof scope.bootEpoch !== "string" || !scope.bootEpoch || (hostEpoch && scope.bootEpoch !== hostEpoch)
      || typeof scope.unit !== "string" || !/^delegatus-agent-[\w.-]+\.scope$/.test(scope.unit))) {
      unverified = true;
      scope = null;
    }
    if (members.size || scope || unverified) {
      const previous = agents.get(key);
      if (previous) for (const [id, member] of previous.members) retainMember(members, id, member);
      agents.set(key, { members, scope: scope ?? previous?.scope, unverified: unverified || previous?.unverified === true });
    }
  }
  for (const key of excluded) agents.delete(key);
  return { agents, excluded, table };
}

/* Let the native root flush, and leave the exit-receipt writer and FIFO drain
   running until their input closes. Escalation reaches only captured identities,
   and never one another agent's record claims by then. */
async function drainAgents(agents, probe, config, versions, tables) {
  const selected = new Map();
  const owners = new Map();
  for (const [key, agent] of agents) {
    for (const [id, member] of agent.members) {
      retainMember(selected, id, member);
      const keys = owners.get(member.pid) ?? new Set();
      keys.add(key);
      owners.set(member.pid, keys);
    }
  }
  const lost = new Set();
  const foreign = new Set();
  let pendingRead;
  const refresh = async () => {
    pendingRead ??= readRegistryEntries(config.stateDirectory, true).then(registry => {
      pendingRead = null;
      if (registry.state !== "read") return new Map();
      // Once protected, a process stays so: its record may already be gone.
      for (const pid of protectedProcesses(registry, agents, config, probe, [...tables, probe.table()])) foreign.add(pid);
      return custodyVersions(registry);
    });
    const current = await pendingRead;
    for (const key of agents.keys()) {
      if (!versions.has(key) || current.get(key) !== versions.get(key)) lost.add(key);
    }
  };
  const options = {
    refresh,
    signal: (pid, signal) => {
      if (!foreign.has(pid) && ![...owners.get(pid)].some(key => lost.has(key))) process.kill(pid, signal);
    },
    sleep: wait, graceMs: 1_000, killMs: 1_000, pollMs: 25,
  };
  const members = [...selected.values()];
  const alive = (member) => !foreign.has(member.pid) && probe.identity(member.pid) === member.identity;
  if (members.length) await refresh();
  for (const member of members) {
    if (!member.root || !alive(member)) continue;
    try { options.signal(member.pid, "SIGTERM"); } catch { /* verify exit below */ }
  }
  await until(() => !members.some(alive), 2_000, options.pollMs, options.sleep);
  // A native engine that needs SIGKILL still has an exit to report. Its
  // waiter is outside its tree and must be able to reap it and fsync first.
  if (members.some(member => !member.helper && alive(member))) await terminate(members.filter(member => !member.helper && alive(member)), probe, options);
  const helpers = members.filter(member => member.helper);
  if (!await until(() => !helpers.some(alive), 1_000, options.pollMs, options.sleep)) {
    await terminate(helpers.filter(alive), probe, options);
  }
  const table = members.length ? probe.table() : null;
  const epoch = probe.bootEpoch();
  const result = { stopped: 0, unverified: 0 };
  await Promise.all([...agents].map(async ([key, { members, scope, unverified }]) => {
    const scopeState = scope ? await drainScope(scope, epoch, async () => {
      await refresh();
      // A signal to the unit reaches everything in it.
      return !lost.has(key) && ![...foreign].some(pid => probe.inUnit?.(pid, scope.unit));
    }) : "gone";
    if (lost.has(key) || unverified || scopeState === "unverified"
      // Another installation's child inside this tree is its own business. An
      // identity recorded for both leaves this agent's end unproven.
      || [...members.values()].some(member => foreign.has(member.pid) ? member.recorded
        : alive(member) || (table?.has(member.pid) && !probe.identity(member.pid)))) result.unverified++;
    else if (members.size || scopeState === "stopped") result.stopped++;
  }));
  return result;
}

async function drainScope(scope, epoch, authorized) {
  if (!scope.bootEpoch || !/^delegatus-agent-[\w.-]+\.scope$/.test(scope.unit)) return "unverified";
  const verdict = epochVerdict(scope.bootEpoch, epoch);
  if (verdict === "earlier-boot") return "gone";
  if (process.platform !== "linux" || verdict !== "this") return "unverified";
  const run = (args) => new Promise(resolve => {
    execFile("systemctl", ["--user", ...args, scope.unit], { timeout: 750 }, (error, stdout) => {
      resolve(!error || stdout.trim() === "not-found" ? stdout.trim() : null);
    });
  });
  const state = () => run(["show", "--value", "-p", "LoadState"]);
  if (!await authorized()) return "unverified";
  const before = await state();
  if (before === "not-found") return "gone";
  if (before !== "loaded") return "unverified";
  if (!await authorized()) return "unverified";
  await run(["kill", "--kill-who=all", "--signal=SIGTERM"]);
  await wait(250);
  if (await state() === "not-found") return "stopped";
  if (!await authorized()) return "unverified";
  await run(["kill", "--kill-who=all", "--signal=SIGKILL"]);
  if (!await authorized()) return "unverified";
  await run(["stop", "--no-block"]);
  const deadline = Date.now() + 1_000;
  do {
    if (await state() === "not-found") return "stopped";
    await wait(25);
  } while (Date.now() < deadline);
  return "unverified";
}

/** Snapshot before stopping the Viewer, then collect any launch it committed
 * during shutdown. A live claim by a different Viewer fences both snapshots. */
export async function stopLauncherAgents(config, viewer, stopViewer) {
  const probe = processProbe();
  const before = await readRegistryEntries(config.stateDirectory, true);
  const first = probe ? agentSnapshot(before, config, probe, viewer) : null;
  const captured = first?.agents ?? new Map();
  await stopViewer();
  const after = await readRegistryEntries(config.stateDirectory, true);
  if (!probe || after.state === "unreadable" || before.state === "read" && after.state === "missing") return { stopped: 0, unverified: 1 };
  // The old Viewer may relinquish its claim in place. A new owner or
  // generation still fences all captured members, even with the same PID.
  const released = new Set(after.entries.filter(entry => entry.claimOwner === null).map(agentKey));
  const previous = custodyVersions(before, released);
  const versions = custodyVersions(after);
  const proven = new Map([...captured].filter(([key]) => previous.get(key) === versions.get(key)));
  const fresh = agentSnapshot(after, config, probe, undefined, proven);
  for (const [key, agent] of captured) {
    if (fresh.excluded.has(key)) continue;
    if (previous.get(key) !== versions.get(key)) {
      // A replacement may have adopted the same processes during Viewer teardown.
      fresh.agents.set(key, { members: new Map(), unverified: true });
      continue;
    }
    const newer = fresh.agents.get(key);
    if (!newer) fresh.agents.set(key, agent);
    else {
      for (const [id, member] of agent.members) retainMember(newer.members, id, member);
      newer.scope ??= agent.scope;
      newer.unverified ||= agent.unverified;
    }
  }
  return drainAgents(fresh.agents, probe, config, versions, [first.table, fresh.table]);
}

/**
 * @param {{ stateDirectory: string, platform?: NodeJS.Platform,
 *   probe?: ReturnType<typeof processProbe>, signal?: (pid: number, signal: NodeJS.Signals) => void,
 *   sleep?: (ms: number) => Promise<void>, launcherWaitMs?: number, graceMs?: number, killMs?: number, pollMs?: number }} input
 * @returns {Promise<StopReport>}
 */
export async function stopEverything(input) {
  const platform = input.platform ?? process.platform;
  const probe = input.probe === undefined ? processProbe(platform) : input.probe;
  const options = {
    signal: input.signal ?? ((pid, value) => { process.kill(pid, value); }),
    sleep: input.sleep ?? wait,
    graceMs: input.graceMs ?? 3_000,
    killMs: input.killMs ?? 2_000,
    pollMs: input.pollMs ?? 50,
  };
  const serviceOptions = { ...options, graceMs: input.graceMs ?? Math.max(options.graceMs, childStopGraceMs(input.stateDirectory)) };
  const launcherWaitMs = input.launcherWaitMs ?? FULL_STOP_TIMEOUT_MS + 5_000;
  /** @type {StopReport} */
  const report = { platform, supported: probe !== null, launchers: [], services: [],
    registry: { state: "missing" }, stopped: [], gone: 0, notProven: [], survived: [] };
  if (!probe) {
    /* No identity probe: nothing can be proven, so nothing is signalled. */
    const registry = await readRegistryEntries(input.stateDirectory);
    report.registry = registry.detail ? { state: registry.state, detail: registry.detail } : { state: registry.state };
    report.notProven = registryTargets(registry.entries).map((target) => ({ ...target, reason: "unsupported-platform" }));
    return report;
  }

  const bootEpoch = probe.bootEpoch();
  const beforeLauncherStop = new Map();
  let capturedBeforeLauncherStop = false;

  /* 1. Each running launcher, then whatever it recorded and left running. */
  for (const { file, record, writtenMs, error } of launcherRecords(input.stateDirectory)) {
    if (error) { report.launchers.push({ state: "unreadable", detail: `${file}: ${error}` }); continue; }
    const verdict = recordVerdict(record, writtenMs, probe, bootEpoch);
    if (verdict === "earlier-boot") { report.launchers.push({ state: "earlier-boot", detail: file }); continue; }
    if (verdict !== "this") {
      const pid = Number.isSafeInteger(record?.launcher?.pid) ? record.launcher.pid : undefined;
      report.launchers.push({ state: "not-proven", ...(pid ? { pid } : {}), detail: file, reason: verdict });
      continue;
    }
    const launcher = recordedProcess(record?.launcher);
    if (launcher) {
      const matches = () => probe.launcherIdentity(launcher.pid) === launcher.startIdentity;
      if (matches()) {
        if (!capturedBeforeLauncherStop) {
          capturedBeforeLauncherStop = true;
          const registry = await readRegistryEntries(input.stateDirectory);
          const table = probe.table();
          const chain = ownChain(table);
          for (const target of registryTargets(registry.entries)) {
            if (target.bootEpoch && epochVerdict(target.bootEpoch, bootEpoch) === "this" && target.startIdentity
              && !chain.has(target.pid) && probe.identity(target.pid) === target.startIdentity) {
              beforeLauncherStop.set(target.pid, { target, members: captureTree({ pid: target.pid, identity: target.startIdentity }, table, probe, chain) });
            }
          }
        }
        /** @type {StopReport["launchers"][number]} */
        const result = { pid: launcher.pid, state: "stopped" };
        if (matches()) { try { options.signal(launcher.pid, "SIGTERM"); } catch { /* exited meanwhile */ } }
        if (!await until(() => !matches(), launcherWaitMs, options.pollMs, options.sleep)) {
          /* Its own shutdown is bounded well under the wait; past it, end it
             and stop what it recorded by those records below. */
          if (matches()) { try { options.signal(launcher.pid, "SIGKILL"); } catch { /* exited meanwhile */ } }
          result.state = await until(() => !matches(), options.killMs, options.pollMs, options.sleep) ? "killed" : "survived";
        }
        report.launchers.push(result);
      }
    }
    for (const role of /** @type {const} */ (["web", "runtimeHost"])) {
      const entry = recordedProcess(record?.[role]);
      if (!entry || probe.launcherIdentity(entry.pid) !== entry.startIdentity) continue;
      /* The pid and start identity match; the install socket in its own
         environment says it is this install's, which a pid alone never does. */
      if (typeof record.socket !== "string" || !record.socket || !probe.ownsInstall(entry.pid, entry.startIdentity, record.socket)) {
        report.services.push({ role, pid: entry.pid, state: "not-proven" });
        continue;
      }
      const identity = probe.identity(entry.pid);
      if (!identity) continue;
      const table = probe.table();
      const outcome = await terminate(captureTree({ pid: entry.pid, identity }, table, probe, ownChain(table)), probe, serviceOptions);
      report.services.push({ role, pid: entry.pid, state: outcome.survivors.length ? "survived" : "stopped" });
    }
  }

  /* Read only now: a Viewer stopped above can no longer start a host this
     reading would miss. */
  const registry = await readRegistryEntries(input.stateDirectory);
  report.registry = registry.detail ? { state: registry.state, detail: registry.detail } : { state: registry.state };
  const targets = registryTargets(registry.entries);

  /* 2. Agent hosts, each proven by boot epoch, pid and start identity. The
     epoch comes first: from another pid namespace, every recorded pid reads
     as missing, which would count a running host as gone. */
  const table = probe.table();
  const chain = ownChain(table);
  const roots = [];
  const stoppedWithLauncher = [];
  for (const target of targets) {
    if (!target.startIdentity || !target.bootEpoch) {
      if (probe.identity(target.pid) === null) report.gone++;
      else report.notProven.push({ ...target, reason: "no-recorded-identity" });
      continue;
    }
    const verdict = epochVerdict(target.bootEpoch, bootEpoch);
    if (verdict === "earlier-boot") { report.gone++; continue; }
    if (verdict !== "this") { report.notProven.push({ ...target, reason: verdict }); continue; }
    /* Exited, or the kernel gave the pid to another process. */
    if (probe.identity(target.pid) !== target.startIdentity) {
      const before = beforeLauncherStop.get(target.pid);
      if (before?.target.startIdentity === target.startIdentity) stoppedWithLauncher.push(before);
      else report.gone++;
      continue;
    }
    if (chain.has(target.pid)) { report.notProven.push({ ...target, reason: "own-process-chain" }); continue; }
    roots.push(target);
  }
  const claimed = new Set();
  const trees = roots.map((target) => {
    const members = captureTree({ pid: target.pid, identity: target.startIdentity }, table, probe, chain)
      .filter((member) => member.pid === target.pid || !claimed.has(member.pid));
    for (const member of members) claimed.add(member.pid);
    return { target, members };
  });
  const outcome = await terminate([...trees, ...stoppedWithLauncher].flatMap(({ members }) => members), probe, options);
  const survivors = new Set(outcome.survivors.map((member) => member.pid));
  for (const { target, members } of trees) {
    const survived = members.some((member) => survivors.has(member.pid));
    /* Exited, or its pid went to another process, between its check and the
       first signal: the stop never reached it. */
    if (!survived && !outcome.signalled.has(target.pid)) { report.gone++; continue; }
    const under = members.filter((member) => member.pid !== target.pid && outcome.signalled.has(member.pid)).length;
    const entry = { pid: target.pid, kind: target.kind, session: target.session, under };
    if (survived) report.survived.push(entry);
    else report.stopped.push(entry);
  }
  for (const { target, members } of stoppedWithLauncher) {
    const entry = { pid: target.pid, kind: target.kind, session: target.session, under: members.length - 1 };
    if (members.some(member => survivors.has(member.pid))) report.survived.push(entry);
    else report.stopped.push(entry);
  }
  return report;
}

/** Whether everything proven to be Delegatus's is gone and every record was
    read and checked. A host recorded without an identity (a tmux agent) or
    running this command fails nothing; a record this command could not check
    from where it runs does.
    @param {StopReport} report */
export function stopSucceeded(report) {
  return report.supported
    && report.launchers.every((launcher) => ["stopped", "killed", "earlier-boot"].includes(launcher.state))
    && report.services.every((service) => service.state === "stopped")
    && report.registry.state !== "unreadable"
    && report.notProven.every((entry) => entry.reason !== "unverifiable" && entry.reason !== "other-pid-namespace")
    && report.survived.length === 0;
}

const TEXT = {
  en: {
    title: "Delegatus stop --all",
    unsupported: (platform) => `Stopping agent hosts is not supported on ${platform}: there is no way here to prove a process is the one Delegatus recorded, so nothing was stopped. Stop Delegatus with Ctrl-C in its terminal; the recorded agent hosts are listed below.`,
    launcher: { stopped: (pid) => `Stopped the launcher (pid ${pid}), and with it the Viewer and the runtime host it started.`,
      killed: (pid) => `The launcher (pid ${pid}) did not stop in time and was killed.`,
      survived: (pid) => `The launcher (pid ${pid}) is still running after SIGKILL.`,
      unreadable: (_pid, detail) => `A launcher record could not be read (${detail}); no Viewer or runtime host was stopped by it.`,
      "earlier-boot": (_pid, detail) => `The launcher record ${detail} was written before this computer last started; nothing was stopped by it.`,
      "not-proven": (pid, detail, reason) => `Left the launcher${pid ? ` (pid ${pid})` : ""} of ${detail} and what it started alone: ${reason === "other-pid-namespace"
        ? "it was recorded in another process namespace, so its pids cannot be checked from here" : "the boot it was recorded in cannot be read here"}.` },
    noLauncher: "No running launcher is recorded.",
    service: { web: "Viewer", runtimeHost: "runtime host" },
    serviceStopped: (name, pid) => `Stopped the ${name} (pid ${pid}) that the launcher left running.`,
    serviceSurvived: (name, pid) => `The ${name} (pid ${pid}) is still running.`,
    serviceNotProven: (name, pid) => `Left the ${name} (pid ${pid}) running: it does not carry this install's runtime-host socket, so it is not proven to be Delegatus's.`,
    registryMissing: "No agent registry: no agent host is recorded.",
    registryUnreadable: (detail) => `The agent registry could not be read (${detail}); no agent host was stopped.`,
    stopped: "Stopped agent hosts:",
    none: "No recorded agent host was running.",
    host: (entry) => `  ${entry.kind} pid ${entry.pid}${entry.session ? ` (${entry.session})` : ""}${entry.under ? `, and ${entry.under} process${entry.under === 1 ? "" : "es"} under it` : ""}`,
    survived: "Still running after SIGKILL:",
    gone: (count) => `${count} recorded process${count === 1 ? " was" : "es were"} already gone.`,
    notProven: "Left running, not proven to be Delegatus's:",
    reason: { "no-recorded-identity": "recorded without a start identity", unverifiable: "its identity cannot be read here",
      "other-pid-namespace": "recorded in another process namespace, so it cannot be checked from here",
      "own-process-chain": "it runs this command", "unsupported-platform": "not checked on this platform" },
  },
  uk: {
    title: "Delegatus stop --all",
    unsupported: (platform) => `На ${platform} зупинка хостів агентів не підтримується: тут не можна довести, що процес той самий, який записав Delegatus, тож нічого не зупинено. Зупиніть Delegatus через Ctrl-C у його терміналі; записані хости агентів перелічено нижче.`,
    launcher: { stopped: (pid) => `Зупинено лаунчер (pid ${pid}), а з ним Viewer і runtime host, які він запустив.`,
      killed: (pid) => `Лаунчер (pid ${pid}) не зупинився вчасно, його вбито.`,
      survived: (pid) => `Лаунчер (pid ${pid}) працює навіть після SIGKILL.`,
      unreadable: (_pid, detail) => `Не вдалося прочитати запис лаунчера (${detail}); Viewer і runtime host за ним не зупинено.`,
      "earlier-boot": (_pid, detail) => `Запис лаунчера ${detail} зроблено до останнього запуску комп'ютера; за ним нічого не зупинено.`,
      "not-proven": (pid, detail, reason) => `Лаунчер${pid ? ` (pid ${pid})` : ""} із ${detail} і те, що він запустив, не зупинено: ${reason === "other-pid-namespace"
        ? "його записано в іншому просторі імен процесів, тож звідси його pid не перевірити" : "тут не можна прочитати, в якому запуску системи його записано"}.` },
    noLauncher: "Запущеного лаунчера не записано.",
    service: { web: "Viewer", runtimeHost: "runtime host" },
    serviceStopped: (name, pid) => `Зупинено ${name} (pid ${pid}), який лишив лаунчер.`,
    serviceSurvived: (name, pid) => `${name} (pid ${pid}) досі працює.`,
    serviceNotProven: (name, pid) => `${name} (pid ${pid}) не зупинено: у ньому немає сокета runtime host цієї інсталяції, тож не доведено, що це Delegatus.`,
    registryMissing: "Реєстру агентів немає: жодного хоста агента не записано.",
    registryUnreadable: (detail) => `Не вдалося прочитати реєстр агентів (${detail}); жодного хоста агента не зупинено.`,
    stopped: "Зупинено хости агентів:",
    none: "Жоден записаний хост агента не працював.",
    host: (entry) => `  ${entry.kind} pid ${entry.pid}${entry.session ? ` (${entry.session})` : ""}${entry.under ? `, і процесів під ним: ${entry.under}` : ""}`,
    survived: "Досі працюють після SIGKILL:",
    gone: (count) => `Уже не працювали записаних процесів: ${count}.`,
    notProven: "Лишилися працювати, бо не доведено, що вони Delegatus:",
    reason: { "no-recorded-identity": "записаний без ідентичності запуску", unverifiable: "тут не можна прочитати його ідентичність",
      "other-pid-namespace": "записаний в іншому просторі імен процесів, тож звідси його не перевірити",
      "own-process-chain": "він виконує цю команду", "unsupported-platform": "на цій платформі не перевірявся" },
  },
};

/** The report as the person who asked reads it.
    @param {StopReport} report @param {string} [lang] */
export function formatStopReport(report, lang = "en") {
  const text = TEXT[lang] ?? TEXT.en;
  const lines = [text.title];
  if (!report.supported) lines.push(text.unsupported(report.platform));
  else if (!report.launchers.length) lines.push(text.noLauncher);
  for (const launcher of report.launchers) lines.push(text.launcher[launcher.state](launcher.pid, launcher.detail, launcher.reason));
  for (const service of report.services) {
    const name = text.service[service.role];
    lines.push(service.state === "stopped" ? text.serviceStopped(name, service.pid)
      : service.state === "not-proven" ? text.serviceNotProven(name, service.pid) : text.serviceSurvived(name, service.pid));
  }
  if (report.registry.state === "missing") lines.push(text.registryMissing);
  else if (report.registry.state === "unreadable") lines.push(text.registryUnreadable(report.registry.detail));
  else if (report.supported) {
    if (report.stopped.length) lines.push(text.stopped, ...report.stopped.map(text.host));
    else if (!report.survived.length) lines.push(text.none);
  }
  if (report.survived.length) lines.push(text.survived, ...report.survived.map(text.host));
  if (report.gone) lines.push(text.gone(report.gone));
  if (report.notProven.length) {
    lines.push(text.notProven, ...report.notProven.map((entry) => `${text.host({ ...entry, under: 0 })}: ${text.reason[entry.reason]}`));
  }
  return lines.join("\n");
}

/**
 * `delegatus stop --all`. Returns the exit status.
 * @param {string[]} args
 * @param {{ stateDirectory: string, lang?: "en" | "uk", write?: (text: string) => void }} context
 */
export async function runStopCommand(args, context) {
  const write = context.write ?? ((text) => process.stdout.write(`${text}\n`));
  if (args.length !== 1 || args[0] !== "--all") {
    write(context.lang === "uk"
      ? "Використання: delegatus stop --all\n  Зупиняє Viewer, runtime host і кожен хост агента, який записав Delegatus."
      : "Usage: delegatus stop --all\n  Stops the Viewer, the runtime host and every agent host Delegatus recorded starting.");
    return 2;
  }
  const report = await stopEverything({ stateDirectory: context.stateDirectory });
  write(formatStopReport(report, context.lang));
  return stopSucceeded(report) ? 0 : 1;
}

/* Started by the app menu (src/lib/stopAll.ts), which names the state
   directory the Viewer runs on. */
if (import.meta.main) {
  const value = (flag) => { const index = process.argv.indexOf(flag); return index > 0 ? process.argv[index + 1] ?? null : null; };
  const stateDirectory = value("--state-dir");
  if (!stateDirectory) {
    console.error("stop-all: --state-dir is required");
    process.exit(2);
  }
  const lang = value("--lang") === "uk" ? "uk" : "en";
  process.exitCode = await runStopCommand(["--all"], { stateDirectory, lang });
}
