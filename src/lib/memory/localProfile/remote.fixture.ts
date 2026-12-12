import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { connect, createServer, type AddressInfo } from "node:net";
import { profilePushUrl, type ProfileTransport } from "./remote";
import { roleMemoryCollection } from "../roleStore";
import { PROFILE_REF } from "./format";
import { FORGE_PUSH_BASE, productionPorts, runGit } from "../../../../bin/forge-app-token.mjs";

export const customUrl = "https://tiles.invalid/trays/profile";
export const forgeUrl = "https://github.com/trays/profile";
export const forgeSshUrl = "ssh://github.com/trays/profile";

/** Accept CONNECT for one fixture authority and dial only the second loopback
    TLS listener. The two routes can advertise different visibility. */
export async function fixtureProxy(authority: string, port: number) {
  const server = createServer(client => {
    client.on("error", () => client.destroy());
    let headers = "";
    function handshake(chunk: Buffer) {
      headers += chunk.toString("latin1");
      if (headers.length > 8192) { client.destroy(); return; }
      if (!headers.endsWith("\r\n\r\n")) return;
      client.off("data", handshake);
      if (!headers.startsWith("CONNECT " + authority + " HTTP/1.")) { client.destroy(); return; }
      const endpoint = connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        client.pipe(endpoint).pipe(client);
      });
      client.on("close", () => endpoint.destroy());
      endpoint.on("error", () => client.destroy());
      endpoint.on("close", () => client.destroy());
    }
    client.on("data", handshake);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

export function addFixtureRule(letter: string, scope: string) {
  const id = "r_" + letter.repeat(16), at = "2026-01-01T10:00:00.000Z";
  roleMemoryCollection(true)!.boundedPatch(3, tx => {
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
  anonymous?: (directory: string) => boolean;
  route?: (destination: string, env: NodeJS.ProcessEnv) => string;
  forge?: () => Promise<{ code: number; text: string }>;
  beforePush?: () => Promise<void>;
  afterPush?: (ok: boolean) => void;
  sshConfig?: string;
  forgeRouting?: { alias: string; canonicalDirectory: string };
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
    const appUrl = FORGE_PUSH_BASE + "/trays/profile.git";
    if (!destination || (!fixture.route && ![customUrl, forgeUrl, forgeSshUrl, fixture.forgeRouting?.alias, appUrl].includes(destination)))
      throw Error("Unexpected fixture destination");
    const probe = args.includes("credential.helper=");
    if (probe) {
      if (!cwd || cwd === this.directory || env.HOME !== cwd || env.XDG_CONFIG_HOME !== cwd
        || env.GIT_CONFIG_GLOBAL !== os.devNull || env.GIT_CONFIG_NOSYSTEM !== "1" || env.GIT_TERMINAL_PROMPT !== "0"
        || !args.includes("credential.helper=") || !args.includes(PROFILE_REF)
        || ["GIT_ASKPASS", "SSH_AUTH_SOCK", "GIT_CONFIG_COUNT", "GIT_DIR", "GH_TOKEN"].some(key => key in env))
        throw Error("Anonymous read carried ambient credentials");
      if (!fixture.anonymous?.(fixture.route?.(destination, env) ?? fixture.directory)) return { code: 128, text: "", accessDenied: true };
    }
    if (!probe && fixture.hang) {
      fixture.hang.started(this.deadline);
      return command.call(this, process.execPath, ["-e",
        "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", fixture.hang.pidFile], env, cwd);
    }
    const push = args.includes("push");
    if (push) await fixture.beforePush?.();
    const routing = fixture.forgeRouting;
    if (push && routing) {
      if (!cwd || cwd === this.directory) throw Error("Expected a separate transfer repository");
      // Let the shipped wrapper finish its decision, then resolve its actual
      // Git configuration. Both permitted wire destinations are bare fixtures.
      const scope = args.slice(0, args.indexOf("push"));
      const status = await runGit(args, { ...productionPorts(env, cwd), findGit: () => native,
        exec: async (_git: string, pushArgs: string[], pushEnv: NodeJS.ProcessEnv) => {
          const wire = await profilePushUrl(cwd, destination, (args, directory) =>
            command.call(this, native, [...scope, ...args], pushEnv, directory));
          if (wire !== destination || ![routing.alias, appUrl].includes(wire)) throw Error("Unexpected push destination");
          const local = wire === appUrl ? routing.canonicalDirectory : fixture.directory;
          const transfer = pushArgs.map(arg => arg === destination ? local : arg);
          return (await command.call(this, native, transfer, { ...pushEnv, GIT_ALLOW_PROTOCOL: "file" }, cwd)).code;
        } });
      return { code: status, text: "" };
    }
    const transferTarget = fixture.route?.(destination, env) ?? fixture.directory;
    // Let Git resolve its destination, including any configuration visible
    // at send time. Only file transport is available in this fixture.
    const result = await command.call(this, native, ["-c", "url." + transferTarget + ".insteadOf=" + destination, ...args],
      { ...env, GIT_ALLOW_PROTOCOL: "file" }, cwd);
    if (push) fixture.afterPush?.(result.code === 0);
    return result;
  };
}
