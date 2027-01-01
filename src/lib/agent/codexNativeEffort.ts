import fs from "node:fs";
import path from "node:path";

function configured(file: string): string | null {
  try {
    const config = Bun.TOML.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const profile = typeof config.profile === "string" ? (config.profiles as Record<string, Record<string, unknown>> | undefined)?.[config.profile] : undefined;
    const effort = profile?.model_reasoning_effort ?? config.model_reasoning_effort;
    return typeof effort === "string" ? effort : null;
  } catch { return null; }
}

/** The reasoning effort Codex's own configuration gives a launch that names none:
    the machine's file, the account's, then each `.codex/config.toml` from the root
    down to the working directory, the nearest one last. Null when none names one. */
export function nativeCodexEffort(home: string, cwd: string): string | null {
  const projects: string[] = [];
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    projects.unshift(path.join(directory, ".codex", "config.toml"));
    if (directory === path.dirname(directory)) break;
  }
  return ["/etc/codex/config.toml", path.join(home, "config.toml"), ...projects.filter(file => file !== path.join(home, "config.toml"))]
    .reduce<string | null>((effort, file) => configured(file) ?? effort, null);
}
