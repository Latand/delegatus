import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { packagedMcpLauncher, withReleaseLauncher } from "@/lib/agent/spawnPolicy";
import { stateDir } from "@/lib/configDir";
import { mcpLauncherImports } from "@/runtime-host/mcpRuntimeRelease";

type JsonObject = Record<string, unknown>;

interface RegisteredLauncherSources {
  home: string;
  codexHome: string;
  accountsRoot: string;
  packageCwd: string;
}

function table(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

/** A launcher is its own file and every module it loads beside it. Null when
 * one of them is missing. */
function launcherDigest(launcher: string): string | null {
  try {
    const bin = path.dirname(launcher);
    const digest = createHash("sha256");
    for (const name of [path.basename(launcher), ...mcpLauncherImports(bin)]) {
      digest.update(`${name}\0`).update(fs.readFileSync(path.join(bin, name))).update("\0");
    }
    return digest.digest("hex");
  } catch { return null; }
}

/** The `viewer` entries `scripts/install-mcp.sh` writes: the operator's own
 * Claude and Codex configuration and every managed account's. */
async function registeredViewerEntries(sources: RegisteredLauncherSources): Promise<JsonObject[]> {
  const files = [path.join(sources.home, ".claude.json"), path.join(sources.codexHome, "config.toml")];
  for (const [engine, name] of [["claude", ".claude.json"], ["codex", "config.toml"]] as const) {
    const accounts = await fs.promises.readdir(path.join(sources.accountsRoot, engine)).catch(() => []);
    files.push(...accounts.map(account => path.join(sources.accountsRoot, engine, account, name)));
  }
  const seen = new Set<string>();
  const entries: JsonObject[] = [];
  for (const file of files) {
    try {
      // Managed Codex accounts can share one config.toml through a link.
      const real = await fs.promises.realpath(file);
      if (seen.has(real)) continue;
      seen.add(real);
      const text = await fs.promises.readFile(real, "utf8");
      const config = table(file.endsWith(".toml") ? Bun.TOML.parse(text) : JSON.parse(text));
      const viewer = table(table(config?.[file.endsWith(".toml") ? "mcp_servers" : "mcpServers"])?.viewer);
      if (viewer) entries.push(viewer);
    } catch { /* An absent or unreadable configuration registers nothing. */ }
  }
  return entries;
}

/**
 * Says once, when a release starts serving, that registered MCP
 * configurations start a launcher other than this release's. Nothing is
 * rewritten: agents launched from this install get the release's launcher
 * (`withReleaseLauncher`), and a client started by hand runs what it names.
 */
export async function reportRegisteredLaunchers(
  log: (message: string) => void = console.error,
  sources: RegisteredLauncherSources = {
    home: os.homedir(),
    codexHome: path.resolve(process.env.LLV_CODEX_HOME || path.join(os.homedir(), ".codex")),
    accountsRoot: path.join(path.dirname(stateDir()), "accounts"),
    packageCwd: process.cwd(),
  },
): Promise<void> {
  const own = packagedMcpLauncher(sources.packageCwd);
  const ownDigest = own && launcherDigest(own);
  if (!own || !ownDigest) return;
  const differing = new Map<string, { count: number; replaced: boolean; missing: boolean }>();
  for (const entry of await registeredViewerEntries(sources)) {
    const launcher = Array.isArray(entry.args)
      ? entry.args.find((value): value is string => typeof value === "string" && path.basename(value) === "mcp-server.mjs") : undefined;
    if (!launcher || !path.isAbsolute(launcher)) continue;
    const known = differing.get(launcher);
    if (known) { known.count += 1; continue; }
    if (launcherDigest(launcher) === ownDigest) continue;
    differing.set(launcher, { count: 1, replaced: withReleaseLauncher(entry, sources.packageCwd) !== entry, missing: !fs.existsSync(launcher) });
  }
  if (!differing.size) return;
  log(`[mcp launcher] registered launchers differ from this release's ${own}: ${[...differing].map(([launcher, state]) =>
    `${launcher} (${state.count} configuration${state.count === 1 ? "" : "s"}${state.missing ? ", missing" : ""}; ${state.replaced
      ? "agents started by Delegatus get this release's launcher" : "agents started by Delegatus over stdio run it as registered"})`).join("; ")}`);
}
