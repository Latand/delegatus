import fs from "node:fs";
import { captureProcessIdentity, processIdentityMayRun, processIdentityStatus, type ProcessIdentity } from "../src/lib/processIdentity";
import { procBackend } from "../src/lib/proc";
import { recordedSupervisorObligation, recordedSupervisorRefusal, supervisorCancellation, writeEnvelope } from "../src/lib/recordedChecks/wire";
import { cpuBudgetTimer, cpuInheritedWaitMs } from "../src/lib/runtime/cpuAdmissionBudget";
import { waitForOwnedScopeDrain } from "../src/lib/testing/ownedDrain";
import { ownedProcessCommand, ownedProcessReport } from "../src/lib/testing/ownedProcessReport";

const [ledger, ownerJson, declaredLimit = "900000"] = process.argv.slice(2);
const owner = JSON.parse(ownerJson!) as ProcessIdentity;
const recorded = recordedSupervisorObligation();
const input = fs.openSync(ledger!, "r");
const owned = new Map<string, ProcessIdentity>();
// A descendant's parent is usually gone once the descendant is judged, so
// name it when the edge is observed.
const origins = new Map<string, string>();
const remember = (identity: ProcessIdentity, parent?: number) => {
  if (!identity.startIdentity || !identity.bootEpoch) return;
  const key = JSON.stringify(identity);
  if (parent !== undefined && !owned.has(key)) origins.set(key, `child of ${parent}: ${ownedProcessCommand(procBackend.readArgv(parent))}`);
  owned.set(key, identity);
};
const children = (pid: number): number[] => {
  const result = new Set<number>();
  const gone = (error: unknown) => ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
  try {
    // A fork belongs to the calling thread's kernel child list. Walk every
    // thread of this recorded parent, without opening unrelated processes.
    for (const tid of fs.readdirSync(`/proc/${pid}/task`)) {
      try {
        for (const child of fs.readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").trim().split(/\s+/)) {
          if (child) result.add(Number(child));
        }
      } catch (error) { if (!gone(error)) throw error; }
    }
  } catch (error) { if (!gone(error)) throw error; }
  return [...result];
};
// Bytes after the last line break. The test process may still be writing
// that line, so it waits here for its line break.
let unfinished: Buffer = Buffer.alloc(0);
const read = () => {
  // The writer appends each captured identity once. Retain the file position
  // so completed history cannot repopulate the live ownership set each tick.
  const added = Buffer.concat([unfinished, fs.readFileSync(input)]);
  const end = added.lastIndexOf("\n") + 1;
  unfinished = added.subarray(end);
  for (const line of added.toString("utf8", 0, end).split("\n").filter(Boolean)) remember(JSON.parse(line));
  if (!owned.size) return;
  const parents = process.platform === "linux" ? null : procBackend.ppidMap();
  // Only an identity already recorded from spawn can start a tree walk.
  // Verify every edge while both processes are still present.
  for (const [key, identity] of owned) {
    const status = processIdentityStatus(identity);
    if (status === "dead") { owned.delete(key); origins.delete(key); continue; }
    if (status !== "alive" || !processIdentityMayRun(identity)) continue;
    const descendants = parents ? [...parents].filter(([, parent]) => parent === identity.pid).map(([pid]) => pid) : children(identity.pid);
    for (const pid of descendants) {
      const child = captureProcessIdentity(pid);
      if (procBackend.readPpid(pid) === identity.pid && processIdentityStatus(identity) === "alive") remember(child, identity.pid);
    }
  }
};
// An enclosing portable guardian may stop this guardian after the test dies.
// Finish its recorded ledger before exiting; a default TERM would strand the
// children whose short-lived parent the enclosing poll never observed.
let interrupted = false;
process.on("SIGTERM", () => { interrupted = true; });
process.on("SIGINT", () => { interrupted = true; });
let expired = false;
// The owned runner enforces the declared limit, less its queue waits. This
// bound only covers a runner that did not: give that runner time to finish
// cleanup after its own timer fires.
const limit = Number(declaredLimit);
if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("invalid guardian limit");
const stopTimer = cpuBudgetTimer(limit + 30_000, () => cpuInheritedWaitMs(), () => { expired = true; });
let ready = false;
try {
  while (!interrupted && !expired && !recordedSupervisorRefusal(recorded) && processIdentityStatus(owner) === "alive" && !procBackend.processExited(owner.pid) && !fs.existsSync(`${ledger}.done`)) {
    read();
    if (!ready) {
      fs.writeSync(1, Uint8Array.of(1));
      ready = true;
    }
    await Bun.sleep(100);
  }
  read();
  // An identity that lacks only its line break is whole: own its process like
  // any other. A shorter one names nothing that can be verified or ended.
  if (unfinished.length) {
    let whole: ProcessIdentity | undefined;
    try { whole = JSON.parse(unfinished.toString("utf8")) as ProcessIdentity; } catch { /* Reported below. */ }
    if (whole) { remember(whole); read(); }
  }
  // A recorded process may still be leaving when its owner finishes: acting
  // on a teardown signal, or ending because it saw its owner go. Judge it
  // after the same bounded drain the cgroup check uses; a stop or deadline
  // cleans up at once. Keep walking new descendants while it drains.
  const running = () => [...owned.values()].filter(identity => processIdentityMayRun(identity));
  // The runner marks a command it ended at the limit. What that command left
  // is ended here as part of the deadline; it is not an ownership leak.
  const stoppedAtLimit = fs.existsSync(`${ledger}.deadline`);
  const survivors = interrupted || expired || stoppedAtLimit || recordedSupervisorRefusal(recorded) ? running() : await waitForOwnedScopeDrain({
    members: () => { read(); return running(); },
    wait: milliseconds => Bun.sleep(milliseconds),
    // A stop that arrives while draining ends the wait at once.
    now: () => interrupted ? Infinity : performance.now(),
  });
  const cause = survivors.length ? recordedSupervisorRefusal(recorded) : null;
  const cancellation = cause ? supervisorCancellation(cause) : null;
  for (const identity of survivors) console.error(ownedProcessReport(identity.pid, origins.get(JSON.stringify(identity)) ?? "recorded at its spawn"));
  // An enclosing runner signals this guardian only when it ends the run, at
  // its deadline or on a stop. Whatever the test still used then is ended
  // here with the run. It outlived nothing, and the run already fails for its
  // own cause. A child left behind by a test that finished is judged above,
  // after the drain, and by the enclosing runner itself.
  if (expired || stoppedAtLimit) console.error(`owned test child guardian: declared limit of ${limit} ms reached; ending the command's own processes`);
  else if (survivors.length) console.error(interrupted
    ? `owned test child guardian: run stopped; ending its processes: ${survivors.map(identity => identity.pid).join(", ")}`
    : `owned test child guardian: surviving owned processes: ${survivors.map(identity => identity.pid).join(", ")}`);
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    for (const identity of owned.values()) if (processIdentityMayRun(identity)) {
      try { process.kill(identity.pid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    const deadline = Date.now() + 1_000;
    while (!(interrupted && signal === "SIGTERM") && Date.now() < deadline && [...owned.values()].some(identity => processIdentityMayRun(identity))) await Bun.sleep(20);
    read();
  }
  // The tests are over, so nobody will complete this line. Its process could
  // still be running, and this guardian cannot say.
  if (unfinished.length) {
    const pid = /^\{"pid":(\d+),/.exec(unfinished.toString("utf8"))?.[1];
    console.error(`owned test child guardian: ledger ends with an unfinished line (${unfinished.length} bytes, ${pid ? `pid ${pid}` : "no pid"}); a process it recorded may have survived`);
  }
  if ([...owned.values()].some(identity => processIdentityMayRun(identity))) throw new Error("owned test child guardian could not end an owned process");
  if (recorded) {
    if (unfinished.length) throw new Error("recorded child cleanup has an unfinished ledger line");
    if ([...owned.values()].some(identity => processIdentityMayRun(identity)))
      throw new Error("recorded child cleanup has an unverified identity");
    writeEnvelope(`${ledger}.cleanup.json`, { owner, complete: true, cancellation });
  }
  process.exitCode = expired || unfinished.length || (survivors.length && !stoppedAtLimit) ? 1 : 0;
} finally { stopTimer(); fs.closeSync(input); }
