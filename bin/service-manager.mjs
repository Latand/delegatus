import { spawn } from "node:child_process";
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
      if (bytes > 65536) { stop(new Error("Service manager output exceeds the diagnostic bound")); return; }
      if (output) stdout += chunk; else stderr += chunk;
    };
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => collect(chunk, true));
    child.stderr.on("data", chunk => collect(chunk, false));
    child.stdout.on("error", stop); child.stderr.on("error", stop);
    child.once("error", error => { failure ??= error; });
    child.once("close", code => {
      clearTimeout(timer); signal?.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}
