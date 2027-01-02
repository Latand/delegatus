import fs from "node:fs";
import path from "node:path";
import { effortWithoutMode, PERSISTENT_EFFORT } from "./efforts";

type Layer = Record<string, unknown>;
const text = (value: unknown) => typeof value === "string" ? value : undefined;

function layer(file: string): Layer {
  try { return Bun.TOML.parse(fs.readFileSync(file, "utf8")) as Layer; }
  catch { return {}; }
}

/** The project's own layers: each `.codex/config.toml` from the project root down to the
    working directory. Codex finds the root by its markers and reads nothing above it; a
    directory outside any project is its own root. */
function projectLayers(cwd: string, home: string, markers: readonly string[]): Layer[] {
  const chain: string[] = [];
  let root = -1;
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    chain.push(directory);
    if (markers.some((marker) => fs.existsSync(path.join(directory, marker)))) { root = chain.length; break; }
    if (directory === path.dirname(directory)) break;
  }
  return chain.slice(0, Math.max(root, 1)).reverse().map((directory) => path.join(directory, ".codex", "config.toml"))
    .filter((file) => file !== path.join(home, "config.toml")).map(layer);
}

/**
 * The ordinary effort a command that names none has to carry so that it cannot start in
 * persistent mode; null when none of Codex's own configuration puts it there. Codex merges
 * the machine's file, the account's and the project's, and then applies the profile the
 * merged result selects, so a profile may be named in one file and defined in another. It
 * also leaves out the layers of a project it does not trust, which is its own record. Any
 * layer that could supply the mode therefore counts, and the command says the level the
 * merge gives instead, or `high` when that is the mode itself.
 */
export function ordinaryCodexEffort(home: string, cwd: string): string | null {
  const own = [layer("/etc/codex/config.toml"), layer(path.join(home, "config.toml"))];
  const configured = own.findLast((config) => Array.isArray(config.project_root_markers))?.project_root_markers as unknown[] | undefined;
  const layers = [...own, ...projectLayers(cwd, home, configured?.filter((marker): marker is string => typeof marker === "string") ?? [".git"])];
  const profileEffort = (config: Layer, name: string) => text((config.profiles as Record<string, Layer> | undefined)?.[name]?.model_reasoning_effort);
  const last = (read: (config: Layer) => string | undefined) => layers.map(read).findLast((value) => value !== undefined);
  const selected = [...new Set(layers.flatMap((config) => text(config.profile) ?? []))];
  const possible = layers.flatMap((config) => [text(config.model_reasoning_effort), ...selected.map((name) => profileEffort(config, name))]);
  if (!possible.includes(PERSISTENT_EFFORT)) return null;
  const profile = last((config) => text(config.profile));
  const merged = (profile === undefined ? undefined : last((config) => profileEffort(config, profile))) ?? last((config) => text(config.model_reasoning_effort));
  return effortWithoutMode(merged ?? PERSISTENT_EFFORT);
}
