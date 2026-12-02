import os from "node:os";
import path from "node:path";
import type { ProfileTransport } from "./remote";
import { roleMemoryCollection } from "../roleStore";
import { PROFILE_REF } from "./format";

export const customUrl = "https://tiles.invalid/trays/profile";
export const forgeUrl = "https://github.com/trays/profile";
export const forgeSshUrl = "ssh://github.com/trays/profile";

export function addFixtureRule(letter: string, scope: string) {
  const id = "r_" + letter.repeat(16), at = "2026-01-01T10:00:00.000Z";
  roleMemoryCollection(true)!.boundedPatch(2, tx => {
    tx.put({ kind: "rule", scope, id, why: "The trays have matching marks.", rule: "Use tray " + letter + ".",
      state: "active", hints: [], source: { project: "tiles", pipelineId: "tile-run", stageId: "arrange", attempt: 1,
      roleId: "builder", fixRound: false, conversationId: "tile-lesson" }, createdAt: at, changedAt: at });
    const prior = tx.get("s:" + scope);
    const membership = prior?.kind === "scope" ? prior : { active: [], revision: 0 };
    tx.put({ kind: "scope", scope, revision: membership.revision + 1, active: [...membership.active, id], history: [] });
  });
}

export interface FixturePorts {
  directory: string;
  anonymous?: () => boolean;
  forge?: () => Promise<{ code: number; text: string }>;
  beforePush?: () => Promise<void>;
  afterPush?: (ok: boolean) => void;
  sshConfig?: string;
  hang?: { pidFile: string; started: (deadline: number) => void };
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
    if (file === "ssh" && args[0] === "-G" && fixture.sshConfig)
      return command.call(this, file, ["-F", fixture.sshConfig, ...args], env, cwd);
    if (file !== "git") throw Error("Unexpected executable");
    const network = args.some(arg => ["ls-remote", "push", "fetch"].includes(arg));
    if (!network) return command.call(this, native, args, env, cwd);
    const destination = args.at(args.indexOf("--") + 1);
    if (!destination || ![customUrl, forgeUrl, forgeSshUrl, "profile-endpoint"].includes(destination)) throw Error("Unexpected fixture destination");
    const probe = env.GIT_ALLOW_PROTOCOL === "https";
    if (probe) {
      if (!cwd || cwd === this.directory || env.HOME !== cwd || env.XDG_CONFIG_HOME !== cwd
        || env.GIT_CONFIG_GLOBAL !== os.devNull || env.GIT_CONFIG_NOSYSTEM !== "1" || env.GIT_TERMINAL_PROMPT !== "0"
        || !args.includes("credential.helper=") || !args.includes(PROFILE_REF)
        || ["GIT_ASKPASS", "SSH_AUTH_SOCK", "GIT_CONFIG_COUNT", "GIT_DIR", "GH_TOKEN"].some(key => key in env))
        throw Error("Anonymous read carried ambient credentials");
    }
    if (!probe && fixture.hang) {
      fixture.hang.started(this.deadline);
      return command.call(this, process.execPath, ["-e",
        "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", fixture.hang.pidFile], env, cwd);
    }
    const push = args.includes("push");
    if (push) await fixture.beforePush?.();
    const target = probe && !fixture.anonymous?.() ? path.join(fixture.directory, "missing") : fixture.directory;
    // Let Git resolve its destination, including any configuration visible
    // at send time. Only file transport is available in this fixture.
    const url = destination === "profile-endpoint" ? customUrl : destination;
    const result = await command.call(this, native, ["-c", "url." + target + ".insteadOf=" + url, ...args],
      { ...env, GIT_ALLOW_PROTOCOL: "file" }, cwd);
    if (push) fixture.afterPush?.(result.code === 0);
    return result;
  };
}
