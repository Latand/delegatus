import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

export function appLogs(caseHome, pid) {
  const directory = join(caseHome, "Library/Logs/Delegatus");
  try {
    return readdirSync(directory).filter(name => name.startsWith("app-") && name.endsWith(pid === undefined ? ".log" : `-${Number(pid)}.log`)).sort()
      .map(name => readFileSync(join(directory, name), "utf8")).join("");
  } catch { return ""; }
}

export const legacyPageModes = ["already-running", "app-started", "protected", "community-running"];

// Ready captures can precede the web page's first paint. Page evidence must
// include the capture taken after the loading shell clears, in that directory.
export function hasRenderedEvidence(frameNames, label) {
  const prefix = `${label}/`.toLowerCase();
  const page = label.startsWith("reuse-") || label.startsWith("relaunch-") || label.startsWith("protected-reuse-") || legacyPageModes.some(mode => label.startsWith(`legacy-${mode}-`));
  return frameNames.some(name => name.toLowerCase().startsWith(prefix) &&
    (page ? /^\d+-page\.png$/.test(name.slice(prefix.length)) : name.endsWith(".png")));
}

export function hasFinishedPageEvidence(frameNames, label, log) {
  if (log.includes("PAGE failed:")) return false;
  const lines = log.split("\n");
  const finished = lines.lastIndexOf("PAGE state=finished");
  return finished >= 0 && lines.indexOf("CAPTURED page", finished + 1) > finished && hasRenderedEvidence(frameNames, label);
}

export function exited(child) { return child.exitCode !== null || child.signalCode !== null; }
export function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

// Delegatus 1.11.0's launcher stops its server and exits when the first answer
// takes longer than that release's fixed 15 s. A slow runner then has no old
// server for the app to find, so the stand-in starts again inside the caller's
// one deadline. Any other exit is a broken stand-in and fails at once.
export const releasedStartLimit = "The server didn't respond within 15 seconds.";
/** @param {{ launch: () => { closed: () => boolean, output: () => string }, answered: () => Promise<boolean>, until: (label: string, check: () => Promise<boolean>, timeout?: number, diagnostics?: () => string) => Promise<void>, timeout?: number }} options @returns {Promise<number>} how many starts it took */
export async function startReleased({ launch, answered, until, timeout = 180_000 }) {
  let current = launch(), starts = 1;
  await until("released legacy root", async () => {
    if (current.closed()) {
      if (!current.output().includes(releasedStartLimit)) throw new Error(`released launcher exited before it answered\n${current.output()}`);
      current = launch(); starts += 1;
    }
    return answered();
  }, timeout, () => `start ${starts}\n${current.output()}`);
  return starts;
}

// The relaunch cases' installed server. Its phase file selects the answer: absent
// for the first run, any text for the reopened one, `slow` to answer the app's
// probe after its 2 s timeout. Each probe is recorded on arrival, so a case
// counts what the app did and never infers it from elapsed time.
/** @param {{ phase: string, handshake: string, leakedKey: string, probes: string, reopened?: number }} files @returns {string} */
export function relaunchServerSource({ phase, handshake, leakedKey, probes, reopened = 204 }) {
  return `import {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
const server=Bun.serve({hostname:'127.0.0.1',port:Number(process.argv.at(-1)),async fetch(request){
 const url=new URL(request.url), diagnostics=url.pathname==='/api/onboarding/diagnostics';
 const phase=existsSync(${JSON.stringify(phase)})?readFileSync(${JSON.stringify(phase)},'utf8'):'';
 if(!diagnostics && (url.searchParams.has('k') || request.headers.has('cookie') || request.headers.has('authorization'))) writeFileSync(${JSON.stringify(leakedKey)},'received');
 if(diagnostics) appendFileSync(${JSON.stringify(probes)},phase==='slow'?'slow\\n':'prompt\\n');
 if(diagnostics && phase==='slow') await Bun.sleep(4000);
 const status=diagnostics?(phase?${reopened}:204):200;
 return new Response(request.method==='HEAD'?null:'<html><body>Delegatus fixture</body></html>',{status,headers:status===204?{'x-delegatus-diagnostics':'1'}:{}});
}});
writeFileSync(${JSON.stringify(handshake)},JSON.stringify({launcher:process.ppid,server:process.pid,port:server.port}));\n`;
}

// Makes the running app's own server slow and holds the spell until a third
// probe arrives: by then the monitor has judged two unanswered ones, which is
// where it used to show "stopped". Then lets the server answer promptly again.
/** @param {{ setPhase: (phase: string) => void, probes: () => string, log: () => string, until: (label: string, check: () => boolean, timeout?: number, diagnostics?: () => string) => Promise<void>, diagnostics?: () => string }} options */
export async function holdSlowServer({ setPhase, probes, log, until, diagnostics = log }) {
  const count = kind => probes().split("\n").filter(line => line === kind).length;
  const reach = async (label, kind, wanted) => {
    const target = count(kind) + wanted;
    await until(label, () => {
      assert(!log().includes("STATE stopped"), `a slow verified server was reported stopped\n${diagnostics()}`);
      return count(kind) >= target;
    }, 120_000, diagnostics);
  };
  setPhase("slow");
  await reach("monitor keeps probing its slow server", "slow", 3);
  assert(/^MONITOR waiting .*; LISTENER verified /m.test(log()), `the monitor met no unanswered probe of its verified server\n${diagnostics()}`);
  setPhase("reopened");
  await reach("monitor probes the recovered server", "prompt", 1);
}

export function processCensus(pids) {
  return [...pids].sort((a, b) => a - b).map(pid => ({ pid, running: alive(pid) }));
}

// A window can exit while its launcher still writes through the filter. Keep
// that reader alive until the recorded writer exits, including across reuse.
export async function reapEvidenceFilters({ evidenceFilters, until, run, requireStopped = false }) {
  for (const [filterPID, launcherPID] of evidenceFilters) {
    if (!alive(filterPID)) { evidenceFilters.delete(filterPID); continue; }
    if (launcherPID && alive(launcherPID)) {
      assert(!requireStopped, `recorded launcher PID ${launcherPID} must exit before evidence filter cleanup`);
      continue;
    }
    let command;
    try { command = run("/bin/ps", ["-ww", "-p", String(filterPID), "-o", "command="]).trim(); }
    catch (error) { if (alive(filterPID)) throw error; }
    if (alive(filterPID)) {
      assert(/^(?:\/\S*\/)?sed(?:\s|$)/.test(command ?? "") && command.includes(" -l "), `recorded evidence filter PID ${filterPID} belongs to this app fixture`);
      try { process.kill(filterPID, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      await until("owned evidence filter exit", () => !alive(filterPID));
    }
    evidenceFilters.delete(filterPID);
  }
}

export async function end(entry, { owned, until, run, cleanupPIDs, evidenceFilters }) {
  const child = owned.get(entry?.pid);
  if (!child) return;
  if (!exited(child)) child.kill("SIGTERM");
  await until("owned process exit", () => exited(child));
  owned.delete(entry.pid);
  // Read the settled app log: the launcher may have started just before exit.
  if (entry.process === child) {
    const log = appLogs(entry.home, entry.pid);
    for (const match of log.matchAll(/native keeper PID (\d+)/g)) cleanupPIDs?.add(Number(match[1]));
    const filterPID = Number(log.match(/EVIDENCE-FILTER pid (\d+)/)?.[1]);
    const launcherPID = Number(log.match(/APP-LAUNCHER pid (\d+)/)?.[1]);
    if (Number.isSafeInteger(filterPID) && filterPID > 1) {
      cleanupPIDs?.add(filterPID);
      evidenceFilters.set(filterPID, Number.isSafeInteger(launcherPID) && launcherPID > 1 ? launcherPID : undefined);
    }
  }
  await reapEvidenceFilters({ evidenceFilters, until, run });
}

export function intelIsTranslated({ status, stdout = "", stderr = "" }) {
  if (status === 0) {
    const value = String(stdout).trim();
    if (value === "0") return false;
    if (value === "1") return true;
    throw new Error(`Unexpected sysctl.proc_translated value: ${value || "(empty)"}`);
  }
  const message = String(stderr).trim();
  const namesTranslationKey = /sysctl\.proc_translated/i.test(message);
  const missingKey = /unknown oid|no such (?:file|oid)|not found/i.test(message);
  if (status === 1 && namesTranslationKey && missingKey) return false;
  throw new Error(`sysctl.proc_translated failed (${status}): ${message || "(no diagnostic)"}`);
}

/** @returns {["ignore" | "pipe", "pipe", "pipe"]} */
export function smokeStdio(input) {
  return [input === undefined ? "ignore" : "pipe", "pipe", "pipe"];
}

// Every process the smoke starts runs as the runner user, inside the runner's
// one graphical session, so the app reaches the window server. Isolation is
// the data: each case names its own fresh home and inherits nothing else.
/** @returns {Record<string, string>} */
export function smokeEnvironment({ user, home }, settings = {}) {
  if (!user || typeof home !== "string" || !home.startsWith("/")) throw new Error("Invalid smoke session context");
  return {
    ...settings,
    HOME: home, USER: user, LOGNAME: user,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", DELEGATUS_TELEMETRY: "0",
  };
}

// AppKit and WebKit keep these under the session user's own home, whatever
// HOME says. The smoke removes them before each launch so no case reads
// preferences, restored windows or web data an earlier case left.
export function appSessionData(runnerHome, bundle) {
  if (typeof runnerHome !== "string" || !runnerHome.startsWith("/") || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(bundle ?? "")) {
    throw new Error("Invalid app session data owner");
  }
  return [
    `Library/Preferences/${bundle}.plist`,
    `Library/Saved Application State/${bundle}.savedState`,
    `Library/WebKit/${bundle}`,
    `Library/Caches/${bundle}`,
    `Library/HTTPStorages/${bundle}`,
    `Library/HTTPStorages/${bundle}.binarycookies`,
  ].map(path => join(runnerHome, path));
}

// macOS spells one file /tmp/... and /private/tmp/... (also /var and /etc).
// Process rows and expected paths compare in one spelling.
/** @param {string} text */
export function comparablePath(text) {
  return String(text).replace(/(^|\s)\/private\/(tmp|var|etc)\//g, "$1/$2/");
}

// A failed command keeps everything it said: exit, signal, Node's error code
// (ENOBUFS when output outgrew the buffer) and both streams.
/** @param {string} command @param {{ status?: number | null, signal?: string | null, code?: unknown, stdout?: unknown, stderr?: unknown, message?: string }} error */
export function commandFailure(command, error) {
  const head = [`${command} exited ${error?.status ?? 1}`];
  if (error?.signal) head.push(`signal ${error.signal}`);
  if (typeof error?.code === "string") head.push(`(${error.code})`);
  const stderr = String(error?.stderr ?? "").trim();
  const stdout = String(error?.stdout ?? "").trim();
  const message = !stderr && !stdout && error?.message ? `; ${error.message}` : "";
  return `${head.join(" ")}: stderr: ${stderr || "(empty)"}; stdout tail: ${stdout ? stdout.slice(-4000) : "(empty)"}${message}`;
}

// Runs a command while the driver's event loop keeps turning. `stop --all`
// waits until the launcher it signalled is gone; when that launcher is the
// driver's own child, only the driver's event loop can reap it, and a
// synchronous call would leave it a zombie that still answers as running.
// Resolves with stdout; rejects with the exit status, signal, Node code and
// both streams that commandFailure reports.
/** @param {string} command @param {string[]} args @param {{ env?: Record<string, string>, timeout?: number, maxBuffer?: number }} [options] @returns {Promise<string>} */
export function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { encoding: "utf8", timeout: 180_000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (!error) { resolve(stdout); return; }
      const exitCode = /** @type {{ code?: unknown }} */ (error).code;
      reject(Object.assign(error, {
        status: typeof exitCode === "number" ? exitCode : null,
        code: typeof exitCode === "string" ? exitCode : undefined,
        stdout, stderr,
      }));
    });
    child.stdin?.end();
  });
}

// Returns the window message independently of earlier diagnostic observations.
export function plainFailureMessage(log) {
  if (!log.includes("STATE failed")) throw new Error("Missing failure state");
  const message = log.split("STATE failed").at(-1).split("CAPTURED")[0].trim();
  if (!message) throw new Error("Missing failure message");
  if (/HEAD \d|PROBE |LISTENER |START timed out/.test(message)) throw new Error("Technical failure message");
  return message;
}
