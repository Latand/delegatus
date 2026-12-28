import { admissionLockWait } from "./cpu-admission-lock";
import { cpuPriorityFromEnv } from "../src/lib/runtime/cpuPriority";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dlopen, read, type Pointer } from "bun:ffi";
import fs from "node:fs";
import path from "node:path";
import { readAttribution } from "../src/lib/readAttribution";
import { cpuPressurePolicy } from "../src/lib/runtime/cpuPressure";
import { GateCpuPressure } from "../src/lib/runtime/gateCpuPressure";
import { ACTIVE_GATE_PREFIX, cgroupScopeContainsUnit, configuredGateLockDirectory, DEFAULT_GATE_LOCK_DIRECTORY, inheritedCpuSlot, cpuAdmissionFile, CpuAdmissionQueue, CPU_QUEUE_SPACING_MS, CPU_QUEUE_MAX_WAIT_MS, CPU_QUEUE_STALE_GRACE_MS, CPU_QUEUE_UNPOLLED_MS, PUBLICATION_LAUNCH_PROOF_ENV, publicationLaunchDigest } from "../src/lib/runtime/cpuAdmission";
import { reportCpuWait } from "../src/lib/runtime/cpuAdmissionBudget";
import { cpuQueueDetail, ordinal } from "../src/lib/runtime/cpuQueueText";
import { cpuOwnerIdentity, cpuOwnerStatus, cpuOwnerExited, signalSandboxContext } from "../src/lib/runtime/signalSandboxContext";
import type { ProcessIdentity } from "../src/lib/processIdentity";

const policy = cpuPressurePolicy();
const pressure = new GateCpuPressure(policy ? { ...policy, releaseAfterMs: Number(process.env.LLV_GATE_PSI_RELEASE_SECONDS ?? 10) * 1000 } : null);
const [mode, key, pid, extra] = process.argv.slice(2);
// This standalone waiter has no diagnostics consumer. Otherwise its first
// SQLite read starts a procfs sampler that runs every 10 ms even during sleep.
if (mode === "--wait") readAttribution.setEnabled(false);
const dir = configuredGateLockDirectory(process.env.LLV_GATE_LOCK_DIR) ?? DEFAULT_GATE_LOCK_DIRECTORY;
// Only a claim names a slot. Wrappers from #3353 up to #4174 pass their queue
// start (epoch seconds) after `--wait key pid`; managed callers route those
// wrappers to this helper, so a wait ignores the argument.
const claimSlot = mode === "--claim" ? extra : undefined;
function nativeSlotLock(operation = 2) { // LOCK_EX by default
  const errno = process.platform === "darwin" ? "__error" : "__errno_location";
  const library = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
    [errno]: { args: [], returns: "ptr" },
  });
  return (fd: number) => {
    if (library.symbols.flock!(fd, operation | 4) === 0) return true; // LOCK_NB
    // Both platform-specific errno accessors have a pointer return ABI.
    const address = library.symbols[errno]!() as Pointer | null;
    if (address && read.i32(address) === (process.platform === "darwin" ? 35 : 11)) return false;
    throw new Error("could not acquire a heavy command slot lock");
  };
}
if (mode === "--lock-fd") {
  // The shell already opened this descriptor. flock attaches to the shared
  // open file description, so the shell retains it when the helper exits.
  try {
    if (!key || !/^[789]$/.test(key)) throw new Error("invalid heavy command slot descriptor");
    process.exit(nativeSlotLock()(Number(key)) ? 0 : 1);
  } catch (error) {
    console.error(`gate-slot: ${(error as Error).message}`);
    process.exit(70);
  }
}
// Inspect argv, never shell text or the payload after the client's separator.
// Only the two entry points beside this gate can delegate a submission. Match
// the executable the wrapper actually selects, including --dg-run's first
// value (parseArguments in dg-run-step.ts) and stage-checkout's optional ref.
function remoteSubmission(argv: string[], scripts: string, cwd: string, search: string | undefined, bun: string): boolean {
  const [program, script, ...args] = argv;
  if (!program) return false;
  // Bun normalizes parent traversals during script lookup. A symlink
  // followed by ".." can name a different file for a native exec.
  const unambiguous = (file: string) => !file.split(path.sep).includes("..");
  const client = (name?: string) => {
    if (name === "dg-run") return true;
    if (!name || !path.isAbsolute(name) || path.basename(name) !== "dg-run" || !unambiguous(name)) return false;
    const installed = Bun.which("dg-run", { PATH: search ?? "", cwd });
    return !!installed && fs.realpathSync(name) === fs.realpathSync(installed);
  };
  try {
    if (client(program)) return true;
    if (!script || script.startsWith("-") || !["stage-checkout.ts", "dg-run-step.ts"].includes(path.basename(script))) return false;
    if (!["bun", "bun-container", "bun.exe"].includes(path.basename(program)) && program !== bun) return false;
    if (!unambiguous(program) || !unambiguous(script)) return false;
    const interpreter = Bun.which(program, { PATH: search ?? "", cwd });
    if (!interpreter || fs.realpathSync(interpreter) !== fs.realpathSync(bun)) return false;
    const entry = path.isAbsolute(script) ? script : cwd + path.sep + script;
    const name = path.basename(script);
    if (fs.realpathSync(entry) !== path.join(scripts, name)) return false;
    const at = args.indexOf("--");
    if (name === "stage-checkout.ts") {
      return args[0] === "--job" && (at === 1 || at === 2 && !args[1]!.startsWith("-")) && client(args[at + 1]);
    }
    const option = args.indexOf("--dg-run");
    return option >= 0 && option + 1 < at && client(args[option + 1]);
  } catch { return false; }
}
if (mode === "--reuse-slot") {
  if (remoteSubmission(process.argv.slice(3), import.meta.dir, process.cwd(), process.env.PATH, process.execPath)) process.exit(0);
  if (inheritedCpuSlot()) process.exit(0);
  if (process.env.LLV_GATE_SLOT_BROKER && process.env.LLV_GATE_SLOT_LEASE) {
    try {
      const lease = process.env.LLV_GATE_SLOT_LEASE, directory = process.env.LLV_GATE_LOCK_DIR, slots = process.env.LLV_GATE_SLOTS, issuer = process.env.LLV_GATE_SLOT_BROKER;
      // The image also ships this raw queue helper beside its bundled tools.
      // Ordinary queue operations need no broker client; bundled/cache copies
      // find their sibling, while the raw image helper uses the shipped dist.
      const sibling = path.join(import.meta.dir, "check-worker-client.mjs");
      const { reuseGateSlot } = await import(fs.existsSync(sibling) ? sibling : path.join(import.meta.dir, "../dist/gate/check-worker-client.mjs"));
      if (await reuseGateSlot()) {
        const owner = JSON.parse(lease).owner;
        if (process.env.LLV_GATE_SLOT_LEASE !== lease || process.env.LLV_GATE_LOCK_DIR !== directory || process.env.LLV_GATE_SLOTS !== slots || process.env.LLV_GATE_SLOT_BROKER !== issuer
          || cpuOwnerStatus(owner) !== "alive" || cpuOwnerExited(owner)) throw new Error("slot lease changed while validating");
        process.exit(0);
      }
    }
    catch (error) { console.error(`gate-slot: slot lease broker refused: ${(error as Error).message}`); process.exit(69); }
  }
  if (process.env.LLV_GATE_SLOT_LEASE && signalSandboxContext()) {
    console.error("gate-slot: inherited slot ownership is unverified or crosses a user namespace; cross-boundary lease transfer is unsupported");
    process.exit(69);
  }
  process.exit(75);
}
// The shell owns this monitor across readiness, lock races and retry pauses.
// A completed claim ends it before the command's execution clock starts.
if (mode === "--watch-wait") {
  if (!key || !pid) throw new Error("CPU wait monitor needs a private directory and owner PID");
  const owner = cpuOwnerIdentity(Number(pid));
  const endWait = reportCpuWait();
  const cancel = () => { endWait(); process.exit(130); };
  process.on("SIGTERM", cancel); process.on("SIGINT", cancel);
  try {
    fs.writeFileSync(path.join(key, "ready"), "ready", { mode: 0o600 });
    while (!fs.existsSync(path.join(key, "done"))) {
      if (cpuOwnerStatus(owner) === "dead" || cpuOwnerExited(owner)) break;
      await Bun.sleep(100);
    }
  } finally { endWait(); }
  process.exit(0);
}
if (!key || !pid || !["--wait", "--claim", "--release-slot"].includes(mode!)) throw new Error("cpu admission needs a mode, ticket and owner PID");
// Capture the owner before opening can yield on a shared store lock.
const owner = cpuOwnerIdentity(Number(pid));
const priority = cpuPriorityFromEnv();
const lockWait = admissionLockWait(Number(process.env.LLV_CPU_ADMISSION_LOCK_TIMEOUT_MS ?? 30_000));
const endWait = mode === "--release-slot" ? () => {} : reportCpuWait();
let queue: CpuAdmissionQueue | undefined;
const configuredSlots = Number(process.env.LLV_GATE_SLOTS || 6);
if (!Number.isSafeInteger(configuredSlots) || configuredSlots < 1) throw new Error("LLV_GATE_SLOTS must be a positive safe integer");
const portable = process.platform === "win32";
// Match the wrapper's prepared publication search, including when an older
// wrapper hands its wait and claim to this helper.
const firstSlotOnly = !portable && Boolean(process.env.LLV_GATE_PUBLICATION_MEMORY_BYTES);
if (claimSlot && (portable ? claimSlot !== "portable" : !/^[1-9]\d*$/.test(claimSlot) || Number(claimSlot) > (firstSlotOnly ? 1 : configuredSlots))) {
  throw new Error("invalid heavy command slot");
}
const flock = Bun.which("flock");
const capLock = (slot: number, cap: number) => `llv-heavy-gate.slot${slot}.cap${cap}.lock`;
const transitionedGatePrefix = ACTIVE_GATE_PREFIX + "command:bounded:drained:";
// Byte identities of the unmarked launch paths supported at cutover.
// New launchers carry their own evidence across exec and into their service.
const deployedHookDispatchers = new Set([
  "6fbbbb5ef516ac9b829b8fcb20f892b3d89f760a7f689848e957ac67aaa116c3", // 43fab846ad
  "867e4de95599b90771d90670d30ac1ebf94f782c3a26eb5f787975ea5933fd6e", // b0de5fb1ef (#4376)
]);
const historicalHookWrappers = new Set([
  "24baa22e8011141f0ab72534742325f8ba127197a5f2bbebcd05d75a5b5cbe49", // c0ceb7ff5
  "9141276f047b2fb690bde40d00871ec04a481ce24fc63a208d7b4e96ba4b66bc", // 43fab846ad
  "36ddcf5fe4bf51674a36daa9b7b15d231e394ac64ac092e9bb1303443863ba48", // b0de5fb1ef (#4376)
]);

let lockFd: ReturnType<typeof nativeSlotLock> | undefined;
let clockTicks: number | undefined;
function locked(file: string): boolean {
  const filename = `${dir}/${file}`;
  // Observers share the lock. Only an exclusive holder counts as ownership,
  // even if a wait probe overlaps the final claim's capacity check.
  if (flock) {
    const result = spawnSync(flock, ["-sn", filename, "/bin/sh", "-c", ":"], { stdio: "ignore", timeout: 1_000 });
    if (result.status === 0) return false;
    if (result.status === 1) return true;
    throw new Error("could not probe a heavy command slot lock");
  }
  lockFd ??= nativeSlotLock(1); // LOCK_SH
  const fd = fs.openSync(filename, "r");
  try { return !lockFd(fd); } finally { fs.closeSync(fd); }
}

// The pre-cap Linux wrapper can consume its ticket and exec the owned
// runner without opening a slot file. Observe both sides of that exec and
// the runner's cleanup supervisors when establishing a drained pool.
function legacyLinuxGateRunning(queue: CpuAdmissionQueue): boolean {
  const sandbox = signalSandboxContext();
  const proc = sandbox?.hostProc ?? "/proc";
  const uid = fs.statSync(path.join(proc, "self")).uid;
  const pool = fs.realpathSync(dir);
  const epoch = sandbox?.hostEpoch ?? owner.bootEpoch;
  const waiting = new Map<string, string>();
  for (const ticket of queue.waitingGateTickets()) {
    const identity = JSON.parse(ticket.owner);
    if (epoch && identity.bootEpoch === epoch && Number.isSafeInteger(identity.pid) &&
      typeof identity.startIdentity === "string" && identity.startIdentity.startsWith(`${identity.pid}:`)) {
      waiting.set(identity.startIdentity, ticket.key);
    }
  }
  const readArgv = (base: string) => fs.readFileSync(path.join(base, "cmdline")).subarray(0, -1).toString().split("\0");
  const isBun = (command = "") => /^(?:bun|bun-container|bun\.exe)$/.test(path.basename(command));
  const readCwd = (base: string) => () => fs.readlinkSync(path.join(base, "cwd"));
  const checkoutEntry = (entry: string, directoryName: string, cwd: () => string) => {
    const script = path.isAbsolute(entry) ? entry : path.resolve(cwd(), entry);
    const directory = fs.realpathSync(path.dirname(script));
    const root = path.dirname(directory);
    if (path.basename(directory) === directoryName && fs.existsSync(path.join(root, ".git")) &&
      fs.existsSync(path.join(root, "scripts", "gate-runner")) && fs.existsSync(script)) return path.join(directory, path.basename(script));
  };
  const scopedCommand = (command: string[]) =>
    path.basename(command[0] ?? "") === "bash" && command[2] === "--in-cpu-scope" && path.basename(command[1] ?? "") === "gate-slot.sh"
      ? command.slice(3) : command;
  const isHookParent = (command: string[], cwd: () => string) => {
    const argv = scopedCommand(command);
    // This identifies the hook command. Older wrappers could admit it directly.
    const name = path.basename(argv[0] ?? "");
    const bunHook = isBun(name) && argv.length === 3 && argv[2] === "pre-push" && path.basename(argv[1] ?? "") === "local-gate.ts";
    const shellHook = (name === "bash" || name === "sh") && path.basename(argv[1] ?? "") === "pre-push";
    const directHook = name === "pre-push";
    const entry = bunHook ? argv[1] : shellHook ? argv[1] : directHook ? argv[0] : undefined;
    const directory = bunHook ? "scripts" : ".githooks";
    return entry === undefined ? undefined : checkoutEntry(entry, directory, cwd);
  };
  const hookBootstrap = (argv: string[], cwd: () => string) => {
    if (path.basename(argv[1] ?? "") !== "local-gate.ts") return;
    const check = argv.length === 4 && argv[2] === "check-step";
    if (!check && !(argv.length === 3 && (argv[2] === "pre-commit" || argv[2] === "pre-push")) &&
      !(argv.length === 4 && argv[2] === "pre-push" && argv[3] === "--publication-prepare")) return;
    const entry = checkoutEntry(argv[1]!, "scripts", cwd);
    if (entry) return { mode: check ? `check-step ${argv[3]}` : argv[3] ?? argv[2], entry: fs.realpathSync(entry), packaged: false };
    // Canonical gate tools may come from a release image with no Git metadata.
    // The checkout is still the subject. Only a recorded Viewer launch can
    // exempt this preparer (see hookClient).
    if (argv[3] === "--publication-prepare" && path.isAbsolute(argv[1]!) &&
      path.basename(path.dirname(argv[1]!)) === "scripts" && checkoutEntry("scripts/local-gate.ts", "scripts", cwd)) {
      return { mode: argv[3], entry: fs.realpathSync(argv[1]!), packaged: true };
    }
  };
  const hookParentMatches = (proof: ProcessIdentity, parent: string, fields: string[]) => {
    if (!epoch || ["Z", "X", "x"].includes(fields[0]!)) return false;
    const hostPid = Number(path.basename(parent));
    if (proof.bootEpoch === epoch) return proof.pid === hostPid && proof.startIdentity === `${hostPid}:${fields[19]}`;
    // The client can carry the hook's namespace-local identity. The service's
    // launch record carries the translated one. Match either to its live PPID.
    const namespace = fs.readlinkSync(path.join(parent, "ns/pid"));
    if (proof.bootEpoch !== `linux:${epoch.split(":")[1]}:pidns:${namespace}`) return false;
    const status = fs.readFileSync(path.join(parent, "status"), "utf8");
    const localPid = Number(/^NSpid:\s+(.+)$/m.exec(status)?.[1]?.trim().split(/\s+/).at(-1));
    return Number.isSafeInteger(localPid) && proof.pid === localPid && proof.startIdentity === `${localPid}:${fields[19]}`;
  };
  let launches: ReturnType<CpuAdmissionQueue["publicationLaunches"]> | undefined;
  const viewerLaunched = (parent: string, fields: string[]) => {
    const env = readEnvironment(parent);
    const operation = env("LLV_GATE_PUBLICATION_ID"), proof = env(PUBLICATION_LAUNCH_PROOF_ENV);
    if (!operation || !proof) return false;
    // Only the launch that put this secret into the process's exec
    // environment knows the digest its row carries.
    const digest = publicationLaunchDigest(proof);
    return (launches ??= queue.publicationLaunches()).some(launch =>
      launch.operation === operation && launch.proof === digest && hookParentMatches(launch.identity, parent, fields));
  };
  const localPid = (base: string) => /^NSpid:\s+(.+)$/m.exec(fs.readFileSync(path.join(base, "status"), "utf8"))?.[1]?.trim().split(/\s+/).at(-1);
  const hookClient = (command: string[], cwd: () => string, client: string, runner: string) => {
    // The hook starts a second copy under an owned runner before it queues
    // ESLint or the publication checks. An identical command alone can also
    // be run under a legacy grant, so require its original hook process.
    const hook = hookBootstrap(command, cwd);
    if (!hook) return;
    const env = readEnvironment(client);
    const binding = env("LLV_OWNED_RUN_PARENT_IDENTITY");
    let proof: ProcessIdentity | undefined;
    try { if (binding) proof = JSON.parse(binding) as ProcessIdentity; } catch { return false; }
    const clientStat = readStat(client);
    const parentPid = clientStat[1];
    if (!epoch || !proof || !parentPid || !/^[1-9]\d*$/.test(parentPid) || ["Z", "X", "x"].includes(clientStat[0]!)) return;
    const parent = path.join(proc, parentPid);
    const parentStat = readStat(parent);
    if (!hookParentMatches(proof, parent, parentStat)) return;
    const original = hookBootstrap(readArgv(parent), readCwd(parent));
    if (!original || original.mode !== hook.mode) return;
    // The publication preparer records its parent, mode and the entry it
    // started (#4376). That record only binds a launch; it never exempts one.
    const recorded = env("LLV_GATE_UNADMITTED_HOOK_BOOTSTRAP");
    if (recorded !== undefined) {
      let record: { parent?: ProcessIdentity; mode?: string; entry?: string } | null;
      try { record = JSON.parse(recorded); } catch { return false; }
      if (record?.parent?.pid !== proof.pid || record.parent.startIdentity !== proof.startIdentity ||
        record.parent.bootEpoch !== proof.bootEpoch || record.mode !== command[2] || record.entry !== hook.entry) return false;
    } else if (original.entry !== hook.entry) return;
    // The dispatcher starts the runner beside its own entry.
    if (fs.realpathSync(path.join(path.dirname(original.entry), "owned-runner.ts")) !== runner) return false;
    if (hook.packaged || original.packaged) {
      return hook.entry === original.entry && readEnvironment(parent)("LLV_GATE_CANONICAL_TOOLS") === "1" &&
        viewerLaunched(parent, parentStat);
    }
    if (env("LLV_GATE_HOOK_DISPATCH") === binding) return true;
    // The Viewer records each publication preparer it launches by the kernel
    // identity it spawned (src/lib/runtime/publicationLaunch.ts). Every
    // local-gate.ts whose preparer dispatches a cleanup runner starts it
    // directly, so a lane checkout of any age is recognised by this record.
    // The record needs this live parent, still carrying its operation.
    if (original.mode === "--publication-prepare" && viewerLaunched(parent, parentStat)) return true;
    // A deployed dispatcher at the cutover predates the explicit handoff.
    // Bind its live parent proof to the known dispatcher that spawns this
    // exact client directly. A nested gate ticket cannot prove that launch.
    return deployedHookDispatchers.has(createHash("sha256").update(fs.readFileSync(original.entry)).digest("hex"));
  };
  const recordedParent = (identity: ProcessIdentity) => identity.bootEpoch === epoch &&
    cpuOwnerStatus(identity) === "alive" ? path.join(proc, String(identity.pid)) : undefined;
  const readStat = (base: string) => {
    const stat = fs.readFileSync(path.join(base, "stat"), "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  };
  // In the slotless protocol the shell execs the runner in place. Its
  // original ticket contains this exact kernel identity even after exec.
  let history: ReturnType<CpuAdmissionQueue["legacyGateHistory"]> | undefined;
  const wasRetired = (base: string, fields = readStat(base)) =>
    !epoch || (history ??= queue.legacyGateHistory(epoch)).retirements.has(`${path.basename(base)}:${fields[19]}`);
  const skippedAdmission = (launcher: string) => {
    const born = Number(readStat(launcher)[19]);
    if (!epoch || !Number.isSafeInteger(born) || born <= 0) return false;
    const { cutover, retirements } = history ??= queue.legacyGateHistory(epoch);
    if (cutover.boot !== null) {
      // An upgrade cannot reconstruct claims made before observation began.
      // Boot time is monotonic. Round the procfs hundredths up at the boundary.
      if (!cutover.boot.startsWith("linux:")) return false;
      if (cutover.boot.split(":")[1] === epoch.split(":")[1]) {
        if (!cutover.clock || cutover.clock !== fs.readlinkSync(path.join(proc, "self/ns/time")) ||
          cutover.uptime === null || !Number.isFinite(cutover.uptime) || cutover.uptime <= 0) return false;
        clockTicks ??= Number(spawnSync("/usr/bin/getconf", ["CLK_TCK"], { encoding: "utf8", timeout: 1000 }).stdout?.trim());
        if (!Number.isSafeInteger(clockTicks) || clockTicks <= 0 || born <= (cutover.uptime + 0.01) * clockTicks) return false;
      }
    }
    return !retirements.has(`${path.basename(launcher)}:${born}`);
  };
  const samePool = (candidate: string | undefined, uncertain = false): boolean => {
    // A legacy relative value proves neither membership nor exemption.
    // Count it conservatively when looking for possible occupied slots.
    if (candidate && !path.isAbsolute(candidate)) return uncertain;
    try { return fs.realpathSync(candidate || DEFAULT_GATE_LOCK_DIRECTORY) === pool; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };
  const readEnvironment = (base: string) => {
    const fields = fs.readFileSync(path.join(base, "environ"), "utf8").split("\0");
    return (key: string) => fields.find(value => value.startsWith(key + "="))?.slice(key.length + 1);
  };
  const childrenOf = (base: string) => new Set(fs.readdirSync(path.join(base, "task")).flatMap(thread =>
    fs.readFileSync(path.join(base, "task", thread, "children"), "utf8").split(/\s+/).filter(child => /^[1-9]\d*$/.test(child))));
  const queuedHookTicket = (hook: string, parent: string, membership: string) => {
    const command = readArgv(hook);
    // An ordinary hook may be wrapped by the service runner while it opens
    // the queue for its own cleanup command. Prove the nested hook argv from
    // that live wrapper before accepting the relationship.
    const hookCommand = isBun(command[0]) && path.basename(command[1] ?? "") === "owned-runner.ts"
      ? command.slice(2) : command;
    if (!isBun(hookCommand[0]) || !isHookParent(hookCommand, readCwd(hook)) ||
      readStat(hook)[1] !== path.basename(parent) || fs.readFileSync(path.join(hook, "cgroup"), "utf8") !== membership) return undefined;
    const env = readEnvironment(hook);
    if (!samePool(env("LLV_GATE_LOCK_DIR")) || env("LLV_GATE_SLOT_LEASE") !== undefined) return undefined;
    const cwd = readCwd(hook)();
    const script = fs.realpathSync(path.resolve(cwd, hookCommand[1]!));
    for (const pid of childrenOf(hook)) {
      const gate = path.join(proc, pid);
      const stat = readStat(gate);
      const identity = `${pid}:${stat[19]}`;
      const ticket = waiting.get(identity);
      if (stat[1] !== path.basename(hook) || !ticket) continue;
      const rawArgs = readArgv(gate);
      const args = rawArgs.length > 3 && rawArgs[2] === "--in-cpu-scope" && path.basename(rawArgs[1] ?? "") === "gate-slot.sh"
        ? [...rawArgs.slice(0, 2), ...rawArgs.slice(3)] : rawArgs;
      const cwd = readCwd(gate)();
      if (args.length === 6 && path.basename(args[0]!) === "bash" && isBun(args[2]) &&
        args[4] === "pre-push" && args[5] === "--admitted" &&
        fs.realpathSync(path.resolve(cwd, args[3]!)) === script &&
        path.resolve(cwd, args[1]!) === path.join(path.dirname(path.resolve(cwd, args[3]!)), "gate-slot.sh") &&
        fs.readFileSync(path.join(gate, "cgroup"), "utf8") === membership) return { ticket, identity, scope: membership };
    }
    return undefined;
  };
  // A current recorder attests the exact wrapper it spawned. The wrapper
  // carries this path only after taking gate-slot's pre-push parent branch.
  // Resolve both identities against the kernel and link the live command to
  // the original recorded invocation before considering its queued child.
  type RecordedWaitProof = { runId: string; proofFile: string; wrapper: ProcessIdentity; recorder: ProcessIdentity; scope: string };
  const recordedWaitClient = (base: string, command: string[], parentPid?: string): false | RecordedWaitProof => {
    const proofPath = readEnvironment(base)("LLV_GATE_RECORD_WAIT_ONLY");
    if (!proofPath || !path.isAbsolute(proofPath) || path.basename(proofPath) !== "wait-only.json" || !parentPid) return false;
    try {
      const file = path.join(base, "root", proofPath);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 16_384 || stat.uid !== uid || (stat.mode & 0o077) !== 0) return false;
      const phase = JSON.parse(fs.readFileSync(file, "utf8"));
      if (phase.version !== 1 || !/^[a-f0-9]{64}$/.test(phase.runId) ||
        phase.wrapper?.pid !== Number(path.basename(base)) || phase.recorder?.pid !== Number(parentPid) ||
        recordedParent(phase.wrapper) !== base || cpuOwnerExited(phase.wrapper)) return false;
      const recorder = recordedParent(phase.recorder);
      if (!recorder || cpuOwnerExited(phase.recorder) || readStat(base)[1] !== parentPid ||
        fs.readFileSync(path.join(recorder, "cgroup"), "utf8") !== phase.scope ||
        fs.readFileSync(path.join(base, "cgroup"), "utf8") !== phase.scope) return false;
      const argv = readArgv(recorder);
      if (!isBun(argv[0]) || path.basename(argv[1] ?? "") !== "gate-wait.ts" || argv[2] !== "--record" || !argv[3]) return false;
      const cwd = readCwd(recorder)();
      const log = fs.realpathSync(path.join(recorder, "root", path.resolve(cwd, argv[3])));
      const dir = fs.statSync(path.dirname(file));
      if (`${dir.dev}:${dir.ino}` !== phase.directoryIdentity || path.dirname(proofPath) !== phase.log + ".gate" ||
        log !== fs.realpathSync(path.join(recorder, "root", phase.log))) return false;
      const recordedArgs = argv[4] === "--manifest" && argv[6] === "--" ? argv.slice(7) : argv.slice(4);
      const hook = scopedCommand(command);
      if (JSON.stringify(recordedArgs) !== JSON.stringify(hook) || JSON.stringify(hook) !== JSON.stringify(phase.command) ||
        !isHookParent(hook, readCwd(base)) || !samePool(readEnvironment(base)("LLV_GATE_LOCK_DIR"))) return false;
      if (!epoch || (history ??= queue.legacyGateHistory(epoch)).retirements.has(phase.wrapper.startIdentity)) return false;
      return { runId: phase.runId, proofFile: file, wrapper: phase.wrapper, recorder: phase.recorder, scope: phase.scope };
    } catch { return false; }
  };
  // A routed plan has no outer gate ticket. Match its live dispatcher
  // directly to the recorded hook, in the same scope, on each drain probe.
  const dispatchers: string[] = [];
  const pendingDispatches: Array<() => boolean> = [];
  const routedDispatch = (base: string, proof: RecordedWaitProof, matchesScope: (scope: string) => boolean) => {
    const argv = readArgv(base);
    if (!isBun(argv[0]) || argv.length !== 5 || argv[2] !== "pre-push" || argv[3] !== "--admitted" || argv[4] !== "--per-step") return false;
    const membership = fs.readFileSync(path.join(base, "cgroup"), "utf8");
    if (!matchesScope(membership)) return false;
    const parent = path.join(proc, readStat(base)[1]!);
    const hook = readArgv(parent), entry = isHookParent(hook, readCwd(parent));
    if (!entry || !isBun(hook[0]) || fs.readFileSync(path.join(parent, "cgroup"), "utf8") !== membership ||
      fs.realpathSync(entry) !== fs.realpathSync(path.resolve(readCwd(base)(), argv[1]!))) return false;
    const env = readEnvironment(parent);
    const file = env("LLV_GATE_RECORD_WAIT_ONLY");
    return !!file && path.join(proc, String(proof.wrapper.pid), "root", file) === proof.proofFile &&
      !env("LLV_GATE_SLOT_LEASE") && samePool(env("LLV_GATE_LOCK_DIR"));
  };
  const recordedGateWaiting = (proof: RecordedWaitProof, matchesScope: (scope: string) => boolean) => {
    try {
      const phase = JSON.parse(fs.readFileSync(proof.proofFile, "utf8"));
      const child = phase.child;
      if (phase.runId !== proof.runId || phase.wrapper?.startIdentity !== proof.wrapper.startIdentity ||
        phase.recorder?.startIdentity !== proof.recorder.startIdentity || phase.scope !== proof.scope) return undefined;
      const recorder = recordedParent(proof.recorder), wrapper = recordedParent(proof.wrapper);
      if (!recorder || !wrapper || cpuOwnerExited(proof.recorder) || cpuOwnerExited(proof.wrapper) ||
        fs.readFileSync(path.join(recorder, "cgroup"), "utf8") !== proof.scope ||
        fs.readFileSync(path.join(wrapper, "cgroup"), "utf8") !== proof.scope) return undefined;
      if (child === undefined) {
        // procfs can list the dispatcher after its supervisor. Resolve these
        // checks at the end of the same sweep, without a second process scan.
        pendingDispatches.push(() => dispatchers.some(base => {
          try { return routedDispatch(base, proof, matchesScope); }
          catch { return false; }
        }));
        return true;
      }
      if (typeof child?.ticket !== "string" || typeof child.identity?.startIdentity !== "string" ||
        typeof child.scope !== "string") return undefined;
      const identity = child.identity.startIdentity as string;
      if (waiting.get(identity) !== child.ticket) return undefined;
      const gate = path.join(proc, identity.split(":")[0]!);
      if (readStat(gate)[19] !== identity.split(":")[1]) return undefined;
      const membership = fs.readFileSync(path.join(gate, "cgroup"), "utf8");
      if (membership !== child.scope || !matchesScope(membership)) return undefined;
      const hook = path.join(proc, readStat(gate)[1]!);
      if (fs.readFileSync(path.join(hook, "cgroup"), "utf8") !== child.scope) return undefined;
      const parent = path.join(proc, readStat(hook)[1]!);
      const ticket = queuedHookTicket(hook, parent, membership);
      return ticket && ticket.ticket === child.ticket && ticket.identity === identity && ticket.scope === child.scope ? ticket : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  };
  const serviceClients = new Map<string, { unit: string; runner: string; exempt: boolean; recorded?: false | RecordedWaitProof }>();
  const isHookRunner = (argv: string[], base: string) => {
    const command = argv.slice(argv[2] === "--portable" || argv[2] === "--namespace" ? 3 : 2);
    const cwd = readCwd(base);
    const env = readEnvironment(base);
    if (!samePool(env("LLV_GATE_LOCK_DIR"))) return false;
    const hook = isHookParent(command, cwd);
    const runner = fs.realpathSync(path.resolve(cwd(), argv[1]!));
    // A client still has an owned service (or a portable guardian). Without
    // this proof it would look like an older slotless heavy command and
    // block the first local claim even with every slot free.
    const raw = scopedCommand(command);
    const stamp = env("LLV_GATE_HOOK_WRAPPER_IDENTITY");
    const stamped = stamp !== undefined && stamp === `${localPid(base)}:${readStat(base)[19]}`;
    const remote = !hook && stamped && remoteSubmission(raw, path.dirname(runner), cwd(), env("PATH"), path.join(base, "exe"));
    if (!remote && !hook && !hookBootstrap(command, cwd)) return false;
    const explicitlyBypassed = Boolean(hook && stamped);
    // A recorder-backed wrapper must prove its own waiter. Nested runners
    // inherit the phase path but cannot present the wrapper's kernel identity.
    const recorded = explicitlyBypassed && env("LLV_GATE_RECORD_WAIT_ONLY")
      ? recordedWaitClient(base, command, readStat(base)[1]) : undefined;
    const direct = hookClient(command, cwd, base, runner) && !wasRetired(base);
    let exempt = remote || explicitlyBypassed || direct;
    // A historical wrapper still supported at cutover takes its bypass branch
    // for this exact hook argv and execs the runner in its own place, on the
    // service and on the portable fallback alike. Its admitted path holds a
    // slot lock or runs the runner under its live shell. Use the journal where
    // it covers this client. Before that, require the in-place launch.
    const launchedInPlace = () => {
      const parent = readStat(base)[1];
      return /^[1-9]\d*$/.test(parent!) && path.basename(readArgv(path.join(proc, parent!))[1] ?? "") !== "gate-slot.sh";
    };
    exempt ||= Boolean(hook && !env("GIT_DIR") &&
      historicalHookWrappers.has(createHash("sha256")
        .update(fs.readFileSync(path.resolve(cwd(), path.dirname(argv[1]!), "gate-slot.sh"))).digest("hex")) &&
      !wasRetired(base) && (skippedAdmission(base) || launchedInPlace()));
    for (const pid of childrenOf(base)) {
      const child = path.join(proc, pid), args = readArgv(child);
      if (readStat(child)[1] !== path.basename(base)) continue;
      if (path.basename(args[0] ?? "") !== "systemd-run" || args.at(-2) !== "--service" || fs.realpathSync(args.at(-3)!) !== runner) continue;
      const unit = args.find(arg => /^--unit=delegatus-gate-[0-9a-f-]+\.service$/.test(arg))?.slice(7);
      if (!unit) continue;
      serviceClients.set(args.at(-1)!, { unit, runner, exempt, recorded });
      if (recorded !== undefined) return Boolean(recorded && recordedGateWaiting(recorded, scope => cgroupScopeContainsUnit(scope, unit)));
    }
    if (recorded !== undefined) {
      return Boolean(recorded && recordedGateWaiting(recorded, scope => scope === recorded.scope));
    }
    return exempt;
  };
  const serviceCouldUsePool = (base: string, runner: string, file: string) => {
    // Match the live service to the exact systemd-run child of the launch
    // client. The launch record can already have been unlinked by the service.
    const group = /^0::(\/.+\/delegatus-gate-[0-9a-f-]+\.service)$/m.exec(fs.readFileSync(path.join(base, "cgroup"), "utf8"))?.[1];
    if (!group) return true;
    const client = serviceClients.get(file);
    const linked = client?.unit === path.basename(group) && client.runner === fs.realpathSync(runner);
    if (linked && client.recorded !== undefined) {
      // The launch file and unit identify the service. The recorded waiter
      // must still belong to this exact cgroup or one of its child cgroups.
      return !client.recorded || !recordedGateWaiting(client.recorded, scope =>
        scope.split("\n").some(line => line === `0::${group}` || line.startsWith(`0::${group}/`)));
    }
    const invocation = readEnvironment(base)("INVOCATION_ID");
    if (linked && client.exempt && invocation && /^[0-9a-f]{32}$/.test(invocation)) return false;
    const children = childrenOf(base);
    if (!children.size) return true;
    return [...children].some(child => {
      const member = path.join(proc, child);
      const env = readEnvironment(member);
      if (env("LLV_OWNED_TEST_RUN_CGROUP") !== group) return true;
      const membership = fs.readFileSync(path.join(member, "cgroup"), "utf8").split("\n");
      if (!membership.includes(`0::${group}`) && !membership.includes(`0::${group}/entry-${child}`)) return true;
      return samePool(env("LLV_GATE_LOCK_DIR"), true);
    });
  };
  // A top-level wrapper offers its command to the gate runner before it takes
  // any local admission step, in every release that has a runner client. While
  // its own sibling client is still running it holds no ticket and no slot
  // here; if the runner declines, the wrapper queues like any other entrant.
  const routedToRunner = (base: string, argv: string[]) => {
    try {
      const client = fs.realpathSync(path.resolve(readCwd(base)(), path.dirname(argv[1]!), "gate-runner", "client.ts"));
      return [...childrenOf(base)].some(pid => {
        const child = path.join(proc, pid);
        try {
          const fields = readStat(child);
          if (fields[1] !== path.basename(base) || ["Z", "X", "x"].includes(fields[0]!)) return false;
          const args = readArgv(child);
          return isBun(args[0]) && Boolean(args[1]) && fs.realpathSync(path.resolve(readCwd(child)(), args[1]!)) === client;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      });
    } catch (error) {
      // A wrapper without a runner client is judged as before.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };
  const readCandidate = (entry: string, services: string[], inspectService = false) => {
    const base = path.join(proc, entry);
    try {
      const argv = readArgv(base);
      const script = path.basename(argv[1] ?? "");
      if (script === "local-gate.ts" && argv[4] === "--per-step") dispatchers.push(base);
      if (!["gate-slot.sh", "owned-runner.ts", "test-child-guardian.ts"].includes(script)) return false;
      const fields = readStat(base);
      if (["Z", "X", "x"].includes(fields[0]!)) return false;
      const identity = `${entry}:${fields[19]}`;
      if (waiting.has(identity) || (script === "gate-slot.sh" && argv[2] !== "--in-cpu-scope" && owner.startIdentity === identity)) return false;
      if (script === "gate-slot.sh" && argv[2] !== "--in-cpu-scope" && routedToRunner(base, argv)) return false;
      if (script === "owned-runner.ts" && argv[2] === "--service") {
        if (!inspectService) { services.push(entry); return false; }
        // The user manager's supervisor has a clean environment. Its private
        // launch record carries the caller's pool and whether it is a hook
        // parent which deliberately runs outside the gate pool.
        try {
          const launch = JSON.parse(fs.readFileSync(path.join(base, "root", argv[3]!), "utf8"));
          if (!serviceCouldUsePool(base, argv[1]!, argv[3]!)) return false;
          return samePool(launch.env.LLV_GATE_LOCK_DIR, true);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return serviceCouldUsePool(base, argv[1]!, argv[3]!);
        }
      }
      if (script === "owned-runner.ts" && argv[2] === "--namespace-guardian") {
        // runSandboxGate starts its guardian directly, in the owner's scope,
        // before moving the payload into a child cgroup. Follow the kernel
        // PPID in this proc view, never a PID supplied by the workload.
        if (!samePool(readEnvironment(base)("LLV_GATE_LOCK_DIR"), true)) return false;
        const parent = path.join(proc, fields[1]!);
        const launch = readArgv(parent);
        if (argv.length === 4 &&
          (launch[2] === "--namespace" || !launch[2]?.startsWith("--")) &&
          path.basename(launch[1] ?? "") === script &&
          fs.readlinkSync(path.join(parent, "exe")) === fs.readlinkSync(path.join(base, "exe")) &&
          fs.realpathSync(path.resolve(readCwd(parent)(), launch[1]!)) === fs.realpathSync(argv[1]!) &&
          fs.readFileSync(path.join(parent, "cgroup"), "utf8") === fs.readFileSync(path.join(base, "cgroup"), "utf8") &&
          isHookRunner(launch, parent) && !["Z", "X", "x"].includes(readStat(parent)[0]!) &&
          readStat(base)[1] === fields[1]) return false;
        return true;
      } else if (script === "owned-runner.ts" && isHookRunner(argv, base)) return false;
      if (script === "test-child-guardian.ts") {
        const runner = JSON.parse(argv[3]!);
        if (String(runner.pid) === fields[1] && runner.bootEpoch === epoch && cpuOwnerStatus(runner) === "alive") {
          const runnerBase = path.join(proc, String(runner.pid));
          const launch = readArgv(runnerBase);
          if (path.basename(launch[1] ?? "") === "owned-runner.ts" &&
            isHookRunner(launch, runnerBase)) return false;
        }
      }
      return samePool(readEnvironment(base)("LLV_GATE_LOCK_DIR"), true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
      // A live supervisor whose metadata cannot be read is uncertain.
      return fs.existsSync(path.join(base, "stat"));
    }
  };
  const occupied = () => {
    serviceClients.clear();
    dispatchers.length = 0;
    pendingDispatches.length = 0;
    const services: string[] = [];
    return fs.readdirSync(proc).some(entry => {
      if (!/^[1-9]\d*$/.test(entry)) return false;
      try {
        return fs.statSync(path.join(proc, entry)).uid === uid && readCandidate(entry, services);
      }
      catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
    }) || services.some(entry => readCandidate(entry, services, true)) || pendingDispatches.some(verified => !verified());
  };
  // Re-list after inspecting the original processes: cleanup can pass to a
  // newly spawned supervisor while an older process is exiting.
  return occupied() || occupied();
}
/** A held slot without a matching cap lock belongs to the older protocol
 * (or to the hand-run gate). Let it finish before sharing the pool. */
function probeSlots(queue: CpuAdmissionQueue, ownSlot?: string): { busy: number; cap: number; checkLegacy: boolean; firstSlotBusy: boolean } {
  let cap = configuredSlots;
  let busy = 0;
  let firstSlotBusy = false;
  const gates = queue.activeGateSlots();
  if (portable) {
    for (const gate of gates) {
      if (gate.slot !== null) continue;
      if (cpuOwnerStatus(JSON.parse(gate.owner)) === "dead") queue.releaseGateSlot(gate.key, gate.owner);
      else { busy++; cap = Math.min(cap, gate.cap); }
    }
    return { busy, cap, checkLegacy: false, firstSlotBusy };
  }
  const markedSlots = new Set<string>();
  const heldMarkers = new Set<string>();
  const files = fs.readdirSync(dir);
  for (const file of files) {
    const match = /^llv-heavy-gate\.slot([1-9]\d*)\.cap([1-9]\d*)\.lock$/.exec(file);
    if (match && match[1] !== ownSlot && locked(file)) {
      heldMarkers.add(file);
      markedSlots.add(match[1]!);
      cap = Math.min(cap, Number(match[2]));
    }
  }
  for (const gate of gates) {
    if (gate.slot !== null && String(gate.slot) !== ownSlot && !heldMarkers.has(capLock(gate.slot, gate.cap))) {
      queue.releaseGateSlot(gate.key, gate.owner);
    }
  }
  for (const file of files) {
    const match = /^llv-heavy-gate\.slot([1-9]\d*)\.lock$/.exec(file);
    if (match && match[1] !== ownSlot && locked(file)) {
      if (match[1] === "1") firstSlotBusy = true;
      if (!markedSlots.has(match[1]!)) return { busy: 1, cap: 1, checkLegacy: false, firstSlotBusy };
      if (++busy >= cap) return { busy, cap, checkLegacy: false, firstSlotBusy };
    }
  }
  // The held cap lock is the lifetime proof for a current holder's queue
  // fence. An old claim cannot slip in while that fence is visible.
  // A final claimant's provisional marker is excluded by ownSlot above.
  const transitioned = gates.some(gate => gate.slot !== null && gate.key.startsWith(transitionedGatePrefix) &&
    heldMarkers.has(capLock(gate.slot, gate.cap)));
  return { busy, cap, checkLegacy: !transitioned && process.platform === "linux", firstSlotBusy };
}
const cancel = () => {
  // Dead command owners are reaped by the next successful queue check if
  // this best-effort delete cannot obtain the store lock.
  try { queue?.cancel(key); } catch { /* SQLite may still be locked. */ }
  endWait(); queue?.close(); process.exit(130);
};
const checkOwner = () => {
  if (cpuOwnerStatus(owner) === "dead" || cpuOwnerExited(owner)) cancel();
};
process.on("SIGTERM", cancel); process.on("SIGINT", cancel);
class PublicationAdmissionExpired extends Error {}
const parentGuard = setInterval(checkOwner, mode === "--wait" ? 400 : 100);
async function serveQueue(queue: CpuAdmissionQueue) {
  if (mode === "--release-slot") {
    await lockWait(() => queue.releaseGateSlot(`${ACTIVE_GATE_PREFIX}${key}`, JSON.stringify(owner)));
    return;
  }
  const admitBy = Number(process.env.LLV_GATE_PUBLICATION_ADMIT_BY ?? Infinity);
  if (process.env.LLV_GATE_PUBLICATION_ADMIT_BY !== undefined && (!Number.isSafeInteger(admitBy) || admitBy <= 0)) {
    throw new Error("publication CPU admission deadline must be a positive Unix timestamp in milliseconds");
  }
  const lane = process.env.LLV_GATE_LANE_ID, head = process.env.LLV_GATE_PUSH_HEAD;
  const publication = Number.isFinite(admitBy) && lane && head && /^[a-f0-9]{40}$/i.test(head)
    ? JSON.stringify([lane, head.toLowerCase()]) : undefined;
  const checkDeadline = () => {
    if (Date.now() >= admitBy) {
      queue.cancelWaitingCommand(key!, owner);
      throw new PublicationAdmissionExpired();
    }
  };
  let refresh = 0;
  const check = async () => {
    checkDeadline();
    checkOwner();
    const reason = await pressure.check();
    checkDeadline();
    // Sampling yields: the command must still own its ticket before a write.
    checkOwner();
    // Sample pressure on every tick so the release window keeps running.
    // Only the full check below can admit a ticket.
    if (performance.now() < refresh && queue.behindGatePeer(key!)) return { sleeping: true };
    if (mode === "--claim" && !claimSlot) {
      const wait = queue.check(key!, !reason, owner, true, priority, true);
      return { reason, wait, slotBlocked: false };
    }
    // Mark this as a gate ticket in both modes. The queue applies its durable
    // pressure bound, and the shell takes a slot before calling --claim.
    const lastBeforeProbe = queue.lastAdmission();
    const capacity = probeSlots(queue, claimSlot);
    const blockedByReservation = firstSlotOnly && capacity.firstSlotBusy;
    const full = capacity.busy >= capacity.cap || blockedByReservation;
    const legacyBlocks = () => capacity.checkLegacy && queue.lastAdmission() !== null && legacyLinuxGateRunning(queue);
    if (mode === "--claim" && (full || legacyBlocks())) return { reason, wait: null, slotBlocked: true };
    checkOwner();
    const gate = {
      lastBeforeProbe, cap: configuredSlots, publication, occupiedSlots: full ? undefined : capacity.busy,
      firstSlotOnly, firstSlotBusy: capacity.firstSlotBusy,
      slot: claimSlot ? (portable ? null : Number(claimSlot)) : undefined,
    };
    checkDeadline();
    const wait = queue.check(key!, !reason, owner, mode === "--claim", priority, true, gate);
    if (mode === "--wait" && process.env.LLV_GATE_RECORD_WAIT_ONLY &&
      queue.waitingGateTickets().some(ticket => ticket.key === key)) {
      try {
        const file = process.env.LLV_GATE_RECORD_WAIT_ONLY!;
        if (path.isAbsolute(file) && path.basename(file) === "wait-only.json") {
          const phase = JSON.parse(fs.readFileSync(file, "utf8"));
          const parent = JSON.parse(process.env.LLV_OWNED_RUN_PARENT_IDENTITY ?? "null");
          // Store the exact normalized identity checked by CpuAdmissionQueue.
          // In a signal sandbox this is a host PID, so observe its cgroup in
          // the same proc view used by the legacy-holder recheck.
          const identity = owner;
          const procView = signalSandboxContext()?.hostProc ?? "/proc";
          const scope = fs.readFileSync(path.join(procView, String(identity.pid), "cgroup"), "utf8");
          if (phase.version === 1 && phase.recorder?.pid === parent?.pid &&
            phase.recorder?.startIdentity === parent?.startIdentity && cpuOwnerStatus(phase.recorder) === "alive" &&
            identity.pid === owner.pid && typeof identity.startIdentity === "string" && identity.startIdentity.startsWith(`${identity.pid}:`)) {
            const updated = { ...phase, child: { ticket: key, identity, scope } };
            const temp = `${file}.${process.pid}.tmp`;
            fs.writeFileSync(temp, JSON.stringify(updated), { mode: 0o600, flag: "wx" });
            fs.renameSync(temp, file);
          }
        }
      } catch { /* A lost proof remains conservative: the old holder must drain. */ }
    }
    // Legacy observation needs the waiter's registered ticket. Final claims
    // repeat all capacity checks while holding the shared claim lock.
    const cap = mode === "--wait" && !wait ? (full ? (blockedByReservation ? 1 : capacity.cap) : legacyBlocks() ? "legacy-drain" as const : undefined) : undefined;
    return { reason, wait, slotBlocked: false, cap };
  };
  if (mode === "--claim") {
    const { reason, wait, slotBlocked } = await lockWait(check);
    if (wait?.heldBy === "pressure" && reason) console.error(`gate-slot: ${reason}`);
    process.exitCode = !wait && !slotBlocked ? 0 : 75;
  } else {
    let shown = "";
    const poll = process.env.LLV_GATE_POLL_SECONDS;
    const interval = poll === undefined ? 1_250 : Number(poll) * 1_000;
    const pause = (until: number) => Bun.sleep(Math.max(0, Math.min(interval, until - performance.now(), admitBy - Date.now())));
    for (;;) {
      const started = performance.now();
      const { reason, wait, cap, sleeping } = await lockWait(check);
      if (sleeping) {
        await pause(refresh);
        continue;
      }
      let text;
      if (wait) {
        text = wait.heldBy === "pressure" && reason && !wait.stalledMs
          ? `${reason} · ${ordinal(wait.position)} in CPU queue · waited ${Math.floor(wait.waitedMs / 60_000)} min`
          : cpuQueueDetail(wait.position, wait.waitedMs, wait.stalledMs, wait.priority, wait.heldBy);
      } else {
        if (cap === undefined) break;
        const { waitedMs, stalledMs } = queue.slotWait(key!);
        if (cap === "legacy-drain" && waitedMs > CPU_QUEUE_MAX_WAIT_MS + CPU_QUEUE_STALE_GRACE_MS) {
          await lockWait(() => queue.cancelWaitingCommand(key!, owner));
          console.error("gate-slot: no verdict: legacy heavy-command ownership is unverified; retry after the older gate drains or upgrade its wrapper. This check did not start.");
          process.exitCode = 75;
          return;
        }
        const duration = stalledMs === undefined ? `waited ${Math.floor(waitedMs / 60_000)}` : `stalled for ${Math.floor(stalledMs / 60_000)}`;
        text = cap === "legacy-drain" ? `Waiting for legacy heavy commands to drain · ${duration} min`
          : `Waiting for a heavy command slot · all ${cap} busy · ${duration} min`;
      }
      if (text !== shown) { console.error(`gate-slot: ${text}`); shown = text; }
      // Spread followers' writes over 15–20 s, counting the check itself.
      // Even a subsequent 30 s lock wait fits inside the 60 s stale bound.
      const next = started + CPU_QUEUE_UNPOLLED_MS / 4 + ((wait?.position ?? 0) % 20) * 250;
      refresh = poll === undefined && wait && wait.position > 1 ? next : 0;
      await pause(next);
    }
  }
}
try {
  queue = await lockWait(() => {
    checkOwner();
    return new CpuAdmissionQueue(cpuAdmissionFile(), Date.now, CPU_QUEUE_SPACING_MS, CPU_QUEUE_MAX_WAIT_MS, CPU_QUEUE_UNPOLLED_MS,
      { status: cpuOwnerStatus, exited: cpuOwnerExited }, 0);
  });
  await serveQueue(queue);
} catch (error) {
  if (error instanceof PublicationAdmissionExpired) {
    console.error("gate-slot: publication CPU admission expired before checks started");
    process.exitCode = 76;
  } else {
    console.error(`gate-slot: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
} finally { clearInterval(parentGuard); endWait(); queue?.close(); }
