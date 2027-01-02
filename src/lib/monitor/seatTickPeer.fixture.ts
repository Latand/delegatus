import fs from "node:fs";
import path from "node:path";

/** Environment of a second process over the same database, with every other
    directory its own under `dir`. */
export function peerEnvironment(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
  for (const [name, leaf] of [["HOME", "home"], ["XDG_CONFIG_HOME", "config"], ["TMPDIR", "tmp"], ["LLV_STATE_DIR", "state"]] as const) {
    env[name] = path.join(dir, "peer", leaf);
    fs.mkdirSync(env[name], { recursive: true });
  }
  return env;
}

/** Run `script` to its end in another process, with `accounting` open on the
    project, and return what its last expression printed as JSON. The caller is
    blocked meanwhile, so the peer's writes land exactly where it was called. */
export function peer<T>(dir: string, filename: string, project: string, script: string): T {
  const child = Bun.spawnSync([process.execPath, "-e", `
    const { SeatTickAccounting } = await import(${JSON.stringify(path.join(import.meta.dir, "seatTickAccounting.ts"))});
    const accounting = new SeatTickAccounting(${JSON.stringify(filename)}, ${JSON.stringify(project)});
    const result = await (async () => { ${script} })();
    console.log("PEER" + JSON.stringify(result ?? null));
  `], { env: peerEnvironment(dir), stdout: "pipe", stderr: "pipe" });
  const line = child.stdout.toString().split("\n").find(text => text.startsWith("PEER"));
  if (child.exitCode !== 0 || !line) throw new Error(`peer failed: ${child.stderr.toString()}`);
  return JSON.parse(line.slice(4)) as T;
}
