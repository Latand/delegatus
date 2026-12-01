import fs from "node:fs";
import path from "node:path";

import { cliDisplayPath, probeCliVersion } from "@/lib/accounts/engineConnection";

import { findAgentBinary } from "../../../bin/agent-binaries.mjs";
import { AgentInstaller, installerEnvironment, type AgentInstallPorts } from "./job";
import { INSTALL_SOURCES, type InstallProgram, type InstallSource } from "./sources";

/**
 * The install job's test ports over one scratch root: a home and a state
 * folder under it, a clock the test moves, operation ids that count up, and a
 * lookup that searches that home alone. Run as a program it is the "Viewer
 * that dies": it starts one install and exits while the installer still runs.
 */

export type InstallFixtureClock = { now: number };

/** What this fixture's Viewer holds in its own variables: a word an installer must never be handed. */
export const VIEWER_ONLY = "held-by-the-viewer-alone";

export function scriptSources(base: string): Record<InstallProgram, InstallSource> {
  return {
    claude: { ...INSTALL_SOURCES.claude, kind: "script", url: `${base}/claude/install.sh` } as InstallSource,
    antigravity: { ...INSTALL_SOURCES.antigravity, kind: "script", url: `${base}/agy/install.sh` } as InstallSource,
    codex: INSTALL_SOURCES.codex,
  };
}

export function installFixturePorts(root: string, base: string, clock: InstallFixtureClock = { now: 1_700_000_000_000 }, overrides: Partial<AgentInstallPorts> = {}): AgentInstallPorts {
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const sources = overrides.sources ?? scriptSources(base);
  let issued = 0;
  return {
    directory: path.join(root, "state", "agent-install"),
    home,
    now: () => clock.now,
    platform: "linux",
    arch: "x64",
    sources,
    requireHttps: false,
    scriptLimitBytes: 64 * 1024,
    downloadTimeoutMs: 5_000,
    runTimeoutMs: 20_000,
    minimumFreeBytes: 1024 * 1024 * 1024,
    freeBytes: () => 8 * 1024 * 1024 * 1024,
    /* A Viewer's environment carries its own settings and keys; none of them may reach an installer. */
    environment: () => installerEnvironment({ ...process.env, LLV_FIXTURE_SETTING: VIEWER_ONLY, OPENAI_API_KEY: VIEWER_ONLY }, home),
    lookup: async (program) => {
      const binary = findAgentBinary(sources[program].command, { home, includeSystem: false, envPath: "" });
      if (!binary) return { presence: "missing", path: null, version: null };
      const probe = await probeCliVersion(binary);
      return { ...probe, path: probe.presence === "found" ? cliDisplayPath(binary, home) : null };
    },
    installPackage: async () => { throw new Error("no package install in this fixture"); },
    operationId: () => `operation-${String(++issued).padStart(4, "0")}`,
    ...overrides,
  };
}

if (import.meta.main) {
  const [root, base, runTimeoutMs] = process.argv.slice(2) as [string, string, string | undefined];
  const ports = installFixturePorts(root, base, undefined, runTimeoutMs === undefined ? {} : { runTimeoutMs: Number(runTimeoutMs) });
  const started = new AgentInstaller(ports).start("claude");
  const record = path.join(ports.directory, started.operationId, "job.json");
  const deadline = Date.now() + 10_000;
  /* The Viewer dies once the installer's process group is on record. */
  for (;;) {
    try { if (JSON.parse(fs.readFileSync(record, "utf8")).process) break; } catch { /* not written yet */ }
    if (Date.now() > deadline) { process.stderr.write("the installer never started\n"); process.exit(2); }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  process.stdout.write(`${started.operationId}\n`);
  process.exit(0);
}
