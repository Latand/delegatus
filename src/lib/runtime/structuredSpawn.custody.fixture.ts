import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "@/lib/processIdentity";
import { CodexSocketTransport } from "./codexSocketTransport";
import { spawnManagedEngine } from "./agentSignalSandbox";

export async function startRetainedCustodyProcess({
  socket, managedSocket = false, root, env, launchId, nativeProcesses,
}: {
  socket: boolean;
  managedSocket?: boolean;
  root: string;
  env: NodeJS.ProcessEnv;
  launchId: string;
  nativeProcesses: ProcessIdentity[];
}): Promise<{ child: ChildProcessWithoutNullStreams; close: () => Promise<void> }> {
  if (!socket) {
    const child = await spawnManagedEngine(process.execPath, ["--no-env-file", "-e",
      "require('node:fs').appendFileSync(process.argv.at(-2), process.argv.at(-1)+'\\n'); setInterval(() => {}, 1000)",
      "--", path.join(root, "native-starts"), launchId], { env }, null);
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    return { child, close: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    } };
  }
  // The socket adapter needs a short Unix socket name.
  const directory = fs.openSync(root, "r");
  const home = process.env.HOME;
  process.env.HOME = `/proc/${process.pid}/fd/${directory}`;
  const transport = await CodexSocketTransport.launch(process.execPath, ["--no-env-file", "-e", `
    const fs = require("node:fs");
    const file = process.argv.at(-1).slice("unix://".length);
    if (process.env.CUSTODY_DETACHED_MARKER) {
      const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { detached: true });
      fs.writeFileSync(process.env.CUSTODY_DETACHED_MARKER, String(child.pid));
    }
    if (process.env.CUSTODY_EXIT_MARKER) {
      const marker = process.env.CUSTODY_EXIT_MARKER;
      setInterval(() => { if (fs.existsSync(marker)) process.exit(0); }, 2);
    }
    Bun.serve({ unix: file, fetch(req, server) { if (server.upgrade(req)) return; return new Response(); },
      websocket: { message() {} } });
    fs.chmodSync(file, 0o600);
    fs.appendFileSync(process.env.CUSTODY_MARKER, process.env.CUSTODY_LAUNCH + "\\n");
  `], { env: { ...env, CUSTODY_MARKER: path.join(root, "native-starts"), CUSTODY_LAUNCH: launchId } }, undefined,
  managedSocket ? (command, args, options, base) => spawnManagedEngine(command, args, options, null, undefined, env, base) : undefined)
    .catch(error => { fs.closeSync(directory); throw error; }).finally(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  });
  const identity = captureProcessIdentity(transport.pid);
  let closing: Promise<void> | undefined;
  return { child: transport as unknown as ChildProcessWithoutNullStreams, close: () => closing ??= (async () => {
    if (processIdentityStatus(identity) === "alive") {
      const ended = new Promise<void>(resolve => transport.once("exit", () => resolve()));
      transport.kill("SIGKILL");
      await ended;
    }
    transport.disconnect();
    // The exit event can precede the independent wait owner and stderr drain.
    await transport.stderrDrained;
    const deadline = performance.now() + 3_000;
    while (nativeProcesses.some(process => processIdentityStatus(process) === "alive")
      && performance.now() < deadline) await Bun.sleep(10);
    expect(nativeProcesses.every(process => processIdentityStatus(process) === "dead")).toBe(true);
  })().finally(() => fs.closeSync(directory)) };
}
