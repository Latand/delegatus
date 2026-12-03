import fs from "node:fs";

import { cliReport } from "@/lib/accounts/engineConnection";
import { statePath } from "@/lib/configDir";
import { homeDirectory } from "@/lib/platformHome";
import { isStagingMode } from "@/lib/staging";

import { installCodexPackage } from "./codex";
import { AgentInstaller, DOWNLOAD_TIMEOUT_MS, installerEnvironment, MINIMUM_FREE_BYTES, newOperationId, RUN_TIMEOUT_MS, SCRIPT_LIMIT_BYTES, type AgentInstallPorts } from "./job";
import { INSTALL_SOURCES, installPlatformSupport, type InstallOffer } from "./sources";

/**
 * The Viewer's one install job registry, and what this host lets the rows
 * offer (docs/design/onboarding-v2.md §4.3, items 8 and 9, and §7).
 */

/** What the host is, as the gates read it. A test names its own. */
export type InstallHost = { platform: string; arch: string; container: boolean; staging: boolean };

function readHost(): InstallHost {
  return {
    platform: process.platform,
    arch: process.arch,
    /* A Viewer in a container cannot install onto the host: its commands reach the host only through the image's shims. */
    container: process.env.LLV_DOCKER_NSENTER_SHIMS === "1" || fs.existsSync("/.dockerenv"),
    staging: isStagingMode(),
  };
}

function freeBytes(home: string): number | null {
  try {
    const stat = fs.statfsSync(home);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

export function productionInstallPorts(): AgentInstallPorts {
  const home = homeDirectory();
  return {
    directory: statePath("agent-install"),
    home,
    now: Date.now,
    platform: process.platform,
    arch: process.arch,
    sources: INSTALL_SOURCES,
    requireHttps: true,
    scriptLimitBytes: SCRIPT_LIMIT_BYTES,
    downloadTimeoutMs: DOWNLOAD_TIMEOUT_MS,
    runTimeoutMs: RUN_TIMEOUT_MS,
    minimumFreeBytes: MINIMUM_FREE_BYTES,
    freeBytes,
    environment: () => installerEnvironment(process.env, home),
    /* The check the rows already read, run fresh: a program found here is found by the next accounts read too. */
    lookup: (program) => cliReport(program, { fresh: true }),
    installPackage: (_program, source, context) => installCodexPackage(source, context),
    operationId: newOperationId,
  };
}

const HOLDER_KEY = "__delegatusAgentInstall";
type Holder = { [HOLDER_KEY]?: { installer?: AgentInstaller; host?: InstallHost } };

/* One registry per process, shared across the route bundles: each route is its own module graph in a production build,
   and the operation the start route began is the one the poll route reads. */
const holder = ((globalThis as Holder)[HOLDER_KEY] ??= {});

export function agentInstaller(): AgentInstaller {
  return holder.installer ??= new AgentInstaller(productionInstallPorts());
}

export function installHost(): InstallHost {
  return holder.host ?? readHost();
}

/** Tests only: their own registry and host; `null` restores the production ones. */
export function setAgentInstallForTests(replacement: { installer?: AgentInstaller; host?: InstallHost } | null): void {
  holder.installer = replacement?.installer;
  holder.host = replacement?.host;
}

/** How the rows offer an install to this caller on this host. */
export function installOffer(owner: boolean, host: InstallHost = installHost()): InstallOffer {
  const support = installPlatformSupport(host.platform, host.arch);
  if (support === "no_build") return { mode: "no_build", reason: "platform" };
  if (support === "command") return { mode: "command", reason: "platform" };
  if (host.container) return { mode: "command", reason: "container" };
  if (host.staging) return { mode: "command", reason: "staging" };
  if (!owner) return { mode: "command", reason: "member" };
  return { mode: "button", reason: null };
}
