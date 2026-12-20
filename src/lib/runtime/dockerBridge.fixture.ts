import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ENTER_HOST = 'nsenter -t 1 -m -p -C --no-fork -- /usr/bin/setpriv --reuid="\\$uid" --regid="\\$gid" --groups="\\$groups" --';

/** The Dockerfile's host CLI shim, written into the fixture with its host
 * entry replaced by the fixture's own and, optionally, its python3 moved. */
export function bridgeShim(root: string, python = "/usr/bin/python3", engine = "/bin/sh", name = "engine"): string {
  const bin = path.join(root, "bridge-bin"); fs.mkdirSync(bin, { recursive: true });
  const source = fs.readFileSync(path.resolve("Dockerfile"), "utf8").match(/make_nsenter_shim\(\) \{[\s\S]*?\n\}/)![0];
  for (const part of [ENTER_HOST, '"/usr/local/bin/$name"', "/usr/bin/python3"]) expect(source).toContain(part);
  const fixture = source.replace(ENTER_HOST, '"\\$FIXTURE_ENTER"').replaceAll('"/usr/local/bin/$name"', `"${bin}/$name"`).replaceAll("/usr/bin/python3", python);
  const made = spawnSync("bash", ["-c", `${fixture}\nmake_nsenter_shim ${name} '${engine.replaceAll("'", "'\\''")}'`], { encoding: "utf8" });
  expect(made.status, made.stderr).toBe(0);
  return path.join(bin, name);
}

/* The image's nsenter is setuid, so glibc starts it in secure-execution mode
 * and removes TMPDIR from its environment (glibc's unsecure variables). This
 * enter step does what that loader does, then runs the host side. */
export function secureExecEnter(root: string): string {
  const enter = path.join(root, "secure-enter");
  fs.writeFileSync(enter, `#!/bin/sh\nexec env -u TMPDIR "$@"\n`, { mode: 0o700 });
  return enter;
}
