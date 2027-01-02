import { execFile, execFileSync } from "node:child_process";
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
// The launcher asks its own question, so the server can answer this driver just
// before the limit stops it. Only this line says the launcher accepted the start.
export const releasedStartAccepted = /^ {2}Open http:\/\/127\.0\.0\.1:\d+\/\S* in your browser\.$/m;
/** @param {{ launch: () => { closed: () => boolean, output: () => string }, answered: () => Promise<boolean>, until: (label: string, check: () => Promise<boolean>, timeout?: number, diagnostics?: () => string) => Promise<void>, timeout?: number }} options @returns {Promise<number>} how many starts it took */
export async function startReleased({ launch, answered, until, timeout = 180_000 }) {
  let current = launch(), starts = 1, accepted = false;
  await until("released legacy root", async () => {
    if (current.closed()) {
      if (!current.output().includes(releasedStartLimit)) throw new Error(`released launcher exited before it answered\n${current.output()}`);
      current = launch(); starts += 1; accepted = false;
    }
    accepted ||= releasedStartAccepted.test(current.output());
    return accepted && answered();
  }, timeout, () => `start ${starts}\n${current.output()}`);
  return starts;
}

// The app starts the old launcher once and then shows its failure screen, so a
// slow runner needs the app opened again. The neighbouring cases have needed
// three starts; five leave room and still end a launcher that never answers.
export const releasedAppStarts = 5;

/** Did this app meet the old launcher's own limit, and nothing else? The limit
 * ends the start before the app saw an answer, or takes away a server the app
 * had just accepted. Every other state is a failure of the case.
 * @param {string} log */
export function appMetReleasedLimit(log) {
  if (!log.split("\n").includes(releasedStartLimit) || releasedStartAccepted.test(log)) return false;
  const states = [...log.matchAll(/^STATE (\S+)/gm)].map(match => match[1]).join();
  if (states === "starting,ready") return true;
  return states === "starting,failed" && /^LAUNCHER exited 1$/m.test(log) && /^FAILURE start-failed$/m.test(log) &&
    /^START timed out; last observation: PROBE free /m.test(log);
}

/** @param {{ log: string, starts: number, allowed?: number }} start */
export function mayOpenAgain({ log, starts, allowed = releasedAppStarts }) {
  return appMetReleasedLimit(log) && starts < allowed;
}

/** @param {{ opened: () => Promise<void>, log: () => string, reopen: (starts: number) => Promise<void>, allowed?: number }} options @returns {Promise<number>} how many starts it took */
export async function openReleasedApp({ opened, log, reopen, allowed = releasedAppStarts }) {
  for (let starts = 1; ; starts += 1) {
    try { await opened(); return starts; }
    catch (error) {
      if (!mayOpenAgain({ log: log(), starts, allowed })) throw new Error(`start ${starts} of ${allowed}: ${error.message}`, { cause: error });
    }
    await reopen(starts);
  }
}

// Hosted runners lose name resolution or a download host for a short time. The
// waits of one run share this allowance, so the job's own limit still holds.
export const outageAllowanceMs = 600_000;
const downloadAttempts = 3;

/** @param {number} status */
export function hostAnswered(status) { return status > 0 && status < 500; }

/** Reads one curl probe. curl names the address it reached last, so the host is
 * the one a redirect led to when that is the silent one.
 * @param {{ url: string, failed: boolean, stdout: string, stderr: string }} probe
 * @returns {{ host: string, detail: string } | null} */
export function unansweredHost({ url, failed, stdout, stderr }) {
  const [status, effective] = stdout.trim().split(/\s+/);
  if (!failed && hostAnswered(Number(status))) return null;
  return { host: new URL(effective || url).host, detail: stderr.trim() || `HTTP ${status || "none"}` };
}

/** Probes with the installer's own curl: the same resolver, a new connection.
 * @param {string[]} urls @param {typeof runCommand} [command] */
export async function silentHost(urls, command = runCommand) {
  for (const url of urls) {
    const probe = await command("/usr/bin/curl", ["--head", "--location", "--silent", "--show-error", "--connect-timeout", "15", "--max-time", "30",
      "--output", "/dev/null", "--write-out", "%{http_code} %{url_effective}", url]).then(
      stdout => ({ failed: false, stdout, stderr: "" }),
      error => ({ failed: true, stdout: String(error.stdout ?? ""), stderr: String(error.stderr || error.message) }));
    const silent = unansweredHost({ url, ...probe });
    if (silent) return silent;
  }
  return null;
}

/** @param {{ silent: unknown, waitedMs: number, allowanceMs: number }} outage @returns {"go" | "wait" | "fail"} */
export function outageDecision({ silent, waitedMs, allowanceMs }) {
  if (!silent) return "go";
  return waitedMs < allowanceMs ? "wait" : "fail";
}

/** @param {{ probe: () => Promise<{ host: string, detail: string } | null>, allowance: { leftMs: number }, sleep: (ms: number) => Promise<unknown>, log: (line: string) => void, now?: () => number }} options */
export async function waitForHosts({ probe, allowance, sleep, log, now = Date.now }) {
  const began = now();
  let last = null;
  for (;;) {
    const silent = await probe();
    const waitedMs = now() - began, seconds = Math.round(waitedMs / 1000);
    const decision = outageDecision({ silent, waitedMs, allowanceMs: allowance.leftMs });
    if (decision === "fail") throw new Error(`download host ${silent.host} did not answer for ${seconds} s, the whole outage allowance left to this run: ${silent.detail}`);
    if (decision === "go") {
      if (last) {
        allowance.leftMs = Math.max(0, allowance.leftMs - waitedMs);
        log(`download host ${last.host} did not answer (${last.detail}); it answered after ${seconds} s`);
      }
      return;
    }
    last = silent;
    await sleep(5_000);
  }
}

/** Does this line of curl or Bun say that a host did not answer? A wrong
 * checksum, a missing file or a refused lock never does.
 * @param {string} line */
export function unansweredDownload(line) {
  return /^curl: \((?:6|7|28|35|52|56)\) /.test(line) || /^curl: \(22\) .* error: 5\d\d$/.test(line) ||
    /^error: \w+ downloading (?:tarball|package manifest) /.test(line) || /^error: GET https?:\/\/\S+ - 5\d\d$/.test(line);
}

/** Did the app's latest installation end because a download host was silent?
 * The installer stops at its first error, so its last own line is the cause.
 * @param {string} log */
export function installOutage(log) {
  const installing = log.lastIndexOf("STATE installing\n");
  if (installing < 0) return false;
  const lines = log.slice(installing).split("\n");
  if (!lines.includes("FAILURE install-failed")) return false;
  const own = lines.filter(line => line.trim() && !/^(?:STATE|ACTIONS|FAILURE|CAPTURED|MENU-VALIDATED) /.test(line) && !line.startsWith("An installation is already in progress or could not complete."));
  return unansweredDownload(own.at(-1) ?? "");
}

/** Runs a step that downloads. It starts once its hosts answer, and again only
 * when the step itself reports an outage (`error.outage`).
 * @template T @param {{ ready: () => Promise<void>, step: (attempt: number) => Promise<T>, allowed?: number }} options @returns {Promise<T>} */
export async function throughOutage({ ready, step, allowed = downloadAttempts }) {
  for (let attempt = 1; ; attempt += 1) {
    await ready();
    try { return await step(attempt); }
    catch (error) { if (attempt >= allowed || error?.outage !== true) throw error; }
  }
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

// Each PID with the time it was recorded. A run lasts longer than macOS takes
// to hand out every PID once, so a number alone does not name a process.
/** @extends {Map<number, number>} */
export class RecordedPIDs extends Map {
  /** @param {number} pid */
  add(pid) { return this.set(pid, Date.now()); }
}

/** @param {number} pid @returns {number} the process's start, to the second; NaN when it is gone */
export function processStart(pid) {
  try { return Date.parse(`${execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 }).trim()} UTC`); }
  catch { return NaN; }
}

// A process that started after its PID was recorded is somebody else's. ps gives
// whole seconds; the margin is safe because a PID comes back only after minutes.
const startMarginMs = 5_000;
/** @param {Iterable<number> | Map<number, number>} pids @returns {{ pid: number, running: boolean, reused?: boolean }[]} */
export function processCensus(pids, startOf = processStart) {
  const recorded = pids instanceof Map ? pids : new Map([...pids].map(pid => [pid, Infinity]));
  return [...recorded].sort(([a], [b]) => a - b).map(([pid, recordedAt]) => {
    if (!alive(pid)) return { pid, running: false };
    return startOf(pid) > recordedAt + startMarginMs ? { pid, running: false, reused: true } : { pid, running: true };
  });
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
