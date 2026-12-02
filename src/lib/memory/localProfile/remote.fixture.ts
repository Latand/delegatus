import os from "node:os";
import path from "node:path";
import type { ProfileTransport } from "./remote";
import { PROFILE_REF } from "./format";

export const customUrl = "https://tiles.invalid/trays/profile";
export const forgeUrl = "https://github.com/trays/profile";

export interface FixturePorts {
  directory: string;
  anonymous?: () => boolean;
  forge?: () => Promise<{ code: number; text: string }>;
  beforePush?: () => Promise<void>;
  afterPush?: (ok: boolean) => void;
  hang?: string;
}

/** Replace only the network endpoints at the child boundary. Git still
    advertises, fetches objects, negotiates leases and updates real bare refs. */
export function fixtureCommands(command: ProfileTransport["command"], fixture: FixturePorts): ProfileTransport["command"] {
  const search = (process.env.PATH ?? "").split(path.delimiter)
    .filter(dir => !/\/delegatus\/agent-(?:git-hooks|forge)\//u.test(dir)).join(path.delimiter);
  const native = Bun.which("git", { PATH: search });
  if (!native) throw Error("The fixture requires Git");
  return async function (this: ProfileTransport, file, args, env, cwd) {
    if (file === "gh") {
      if (args.join(" ") !== "api --hostname github.com repos/trays/profile" || !fixture.forge) throw Error("Unexpected forge read");
      return fixture.forge();
    }
    if (file !== "git") throw Error("Unexpected executable");
    const network = args.some(arg => ["ls-remote", "push", "fetch"].includes(arg));
    if (!network) return command.call(this, native, args, env, cwd);
    const destination = args.at(args.indexOf("--") + 1);
    if (!destination || ![customUrl, forgeUrl, "profile-endpoint"].includes(destination)) throw Error("Unexpected fixture destination");
    const probe = env.GIT_ALLOW_PROTOCOL === "https";
    if (probe) {
      if (!cwd || cwd === this.directory || env.HOME !== cwd || env.XDG_CONFIG_HOME !== cwd
        || env.GIT_CONFIG_GLOBAL !== os.devNull || env.GIT_CONFIG_NOSYSTEM !== "1" || env.GIT_TERMINAL_PROMPT !== "0"
        || !args.includes("credential.helper=") || !args.includes(PROFILE_REF)
        || ["GIT_ASKPASS", "SSH_AUTH_SOCK", "GIT_CONFIG_COUNT", "GIT_DIR", "GH_TOKEN"].some(key => key in env))
        throw Error("Anonymous read carried ambient credentials");
    }
    if (!probe && fixture.hang) {
      // Shorten only this child's remaining time. The real timeout owns its stop.
      const timed = Object.create(this, { deadline: { value: Date.now() + 1200 } }) as ProfileTransport;
      return command.call(timed, process.execPath, ["-e",
        "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", fixture.hang], env, cwd);
    }
    const push = args.includes("push");
    if (push) await fixture.beforePush?.();
    const target = probe && !fixture.anonymous?.() ? path.join(fixture.directory, "missing") : fixture.directory;
    const result = await command.call(this, native, args.map(arg => arg === destination ? target : arg),
      { ...env, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" }, cwd);
    if (push) fixture.afterPush?.(result.code === 0);
    return result;
  };
}
