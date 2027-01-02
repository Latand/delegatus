import { execFile } from "node:child_process";

type CodexFailure = "unreadable-list" | "cli-missing" | "too-old" | "unreadable-features" | "config" | "timeout" | "unavailable";

export class CodexLaunchError extends Error {
  constructor(readonly reason: CodexFailure) {
    super(`Codex launch check failed (${reason})`);
  }
}

export type Probe = { stdout: string; stderr: string; status: number | null; signal?: string | null; code?: string };

export function runCodexProbe(binary: string, args: string[], settings: {
  cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number;
}, deadline = Date.now() + settings.timeout): Promise<Probe> {
  const timeout = Math.min(settings.timeout, deadline - Date.now());
  if (timeout <= 0) return Promise.resolve({ status: null, code: "ETIMEDOUT", stdout: "", stderr: "" });
  return new Promise(resolve => {
    execFile(binary, args, { ...settings, timeout, encoding: "utf8" }, (error, stdout, stderr) => resolve({
      stdout, stderr, status: error ? typeof error.code === "number" ? error.code : null : 0,
      signal: error?.signal, code: error?.killed ? "ETIMEDOUT" : typeof error?.code === "string" ? error.code : undefined,
    }));
  });
}

// Retain only known diagnostic prefixes. Even the first line can contain
// arbitrary TOML, credentials, command arguments or an absolute path.
export function diagnostic(result: Probe, origin: "mcp list" | "config/read" | "features list"): CodexFailure {
  const line = result.stderr?.split(/[\r\n]/, 1)[0] ?? "";
  const prefix = line.match(/^(?:error: )?(?:unexpected argument|unrecognized subcommand|failed to load (?:bootstrap )?config(?:uration)?|error loading config|invalid config|TOML parse error)/i)?.[0];
  const reason = result.status === 0 && origin === "features list" ? "unreadable-features"
    : result.status === 0 && origin === "mcp list" ? "unreadable-list"
    : result.code === "ENOENT" ? "cli-missing"
    : result.code === "ETIMEDOUT" || (origin === "config/read" && result.status === 124) ? "timeout"
    : origin === "config/read" && result.status === 78 ? "config"
    : /unexpected argument|unrecognized subcommand/i.test(prefix ?? "") ? "too-old"
    : prefix ? "config" : "unavailable";
  const native = origin === "config/read" ? result.stderr.match(/^native exit=(?:null|[0-9]+) signal=(?:-|SIG[A-Z0-9]+)$/m)?.[0] : null;
  console.warn(`[codex] ${origin} exit=${result.status} signal=${result.signal ?? "-"} reason=${reason} stderr=${prefix ?? (line ? "[redacted]" : "[empty]")}${native ? " " + native : ""}`);
  return reason;
}
