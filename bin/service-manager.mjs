import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

export const SERVICE_NAME = "delegatus.service";
export const AGENT_NAME = "org.delegatus.server";

export function serviceContainer(env = process.env) {
  return env.LLV_DOCKER_NSENTER_SHIMS === "1" || existsSync("/.dockerenv") || existsSync("/run/.containerenv");
}

/** systemctl show-environment uses shell quoting. Decode the config path
 * without evaluating the user's environment as code.
 * @param {string} text @param {string} fallback
 */
export function managerConfigHome(text, fallback) {
  const raw = /^XDG_CONFIG_HOME=(.*)$/m.exec(text)?.[1];
  if (raw === undefined) return fallback;
  let value = "", quote = "";
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (char === "'" && quote !== '"' || char === '"' && quote !== "'") { quote = quote ? "" : char; continue; }
    if (char === "\\" && quote !== "'") { if (++i >= raw.length) throw new Error("unsafe-value"); value += raw[i]; }
    else value += char;
  }
  if (quote || /[\x00-\x1f\x7f]/.test(value)) throw new Error("unsafe-value");
  return value;
}

/** A missing override means enabled; an unreadable list proves neither state.
 * @param {string} text
 * @returns {boolean | null}
 */
export function launchdDisabled(text) {
  const body = text.trim().match(/^disabled services = \{([\s\S]*)\}$/)?.[1];
  if (body === undefined) return null;
  let disabled = false, seen = false;
  for (const line of body.split("\n").map(line => line.trim()).filter(Boolean)) {
    const entry = line.match(/^"([^"\r\n]+)"\s*=>\s*(true|false)\s*[,;]?$/);
    if (!entry) return null;
    if (entry[1] === AGENT_NAME) {
      if (seen) return null;
      seen = true;
      disabled = entry[2] === "true";
    }
  }
  return disabled;
}

/** A bounded subprocess with no shell. Abort waits for the owned child to close.
 * @param {string} command @param {string[]} args
 * @param {{env?: Readonly<Record<string, string | undefined>>, signal?: AbortSignal, timeoutMs?: number}} [options]
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
export function serviceCommand(command, args, { env = process.env, signal, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    // Bun's execFile abort can leave a SIGTERM-resistant child alive. Kill
    // this handle explicitly and retain custody until its close event.
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "", bytes = 0, failure;
    const stop = error => { failure ??= error; child.kill("SIGKILL"); };
    const abort = () => stop(signal.reason);
    const timer = setTimeout(() => stop(Object.assign(new Error("Service manager deadline exceeded"), { killed: true })), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    const collect = (chunk, output) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 65536) {
        stop(Object.assign(new Error("Service manager output exceeds the diagnostic bound"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }));
        return;
      }
      if (output) stdout += chunk; else stderr += chunk;
    };
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => collect(chunk, true));
    child.stderr.on("data", chunk => collect(chunk, false));
    child.stdout.on("error", stop); child.stderr.on("error", stop);
    child.once("error", error => { failure ??= error; });
    child.once("close", (code, exitSignal) => {
      clearTimeout(timer); signal?.removeEventListener("abort", abort);
      if (failure) reject(failure);
      // The client died before it reported. A job it submitted still runs.
      else if (exitSignal || code === null) reject(Object.assign(new Error("Service manager client was interrupted"), { killed: true, signal: exitSignal }));
      else resolve({ code, stdout, stderr });
    });
  });
}

/** Whether the service manager runs this process as a login service. launchd
 * is the parent of its own job and names it; the name alone is inherited by
 * everything the job starts.
 * @param {{ platform?: string, env?: Record<string, string | undefined>, ppid?: number }} [input]
 */
export function launchdOwned({ platform = process.platform, env = process.env, ppid = process.ppid } = {}) {
  return platform === "darwin" && env.XPC_SERVICE_NAME === AGENT_NAME && ppid === 1;
}

/** Why the service manager is sending this launcher TERM: `restart` for a
 * restart job on its unit, `stop` for a stop job, `null` when no job of the
 * manager concerns it (a foreground launcher, `kill`, `delegatus stop --all`).
 * systemd keeps the job type through the whole stop phase of a restart. The
 * unit is found by its main process: this launcher, or the bootstrap that
 * started it and forwards the signal. An unanswered question from a process
 * systemd started itself is `unknown`.
 * @param {{ env?: NodeJS.ProcessEnv, pid?: number, ppid?: number }} [input]
 * @returns {"restart" | "stop" | "unknown" | null}
 */
export function systemdTermination({ env = process.env, pid = process.pid, ppid = process.ppid } = {}) {
  if (process.platform !== "linux" || !env.INVOCATION_ID) return null;
  const unanswered = [String(pid), String(ppid)].includes(env.SYSTEMD_EXEC_PID ?? "") ? "unknown" : null;
  // MANAGERPID is set only by a user manager.
  const ask = args => {
    const result = spawnSync("systemctl", [...(env.MANAGERPID ? ["--user"] : []), ...args], { env, encoding: "utf8", timeout: 2_000 });
    return result.status === 0 && !result.error ? result.stdout : null;
  };
  const listed = ask(["list-jobs", "--no-legend", "--no-pager", "--plain"]);
  if (listed === null) return unanswered;
  const jobs = new Map(listed.split("\n").map(line => line.trim().split(/\s+/))
    .filter(([, unit, type]) => unit?.endsWith(".service") && type).map(([, unit, type]) => [unit, type]));
  if (!jobs.size) return null;
  const shown = ask(["show", "--property=Id", "--property=MainPID", "--", ...jobs.keys()]);
  if (shown === null) return unanswered;
  for (const block of shown.split("\n\n")) {
    const main = Number(/^MainPID=(\d+)$/m.exec(block)?.[1]);
    const type = jobs.get(/^Id=(.+)$/m.exec(block)?.[1] ?? "");
    if (type && main > 1 && (main === pid || main === ppid)) return type === "stop" ? "stop" : "restart";
  }
  return null;
}
