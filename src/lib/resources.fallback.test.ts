import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const observation = JSON.stringify({
  type: "observation", payload: { system: null, sessions: [] }, targets: [],
  diagnostic: { fresh: true, status: "complete", durationMs: 0,
    phases: { systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0 } },
});

// Each case starts a new server process. Only replace unshare, so the real
// supervisor, worker pipes and Linux process discovery exercise every exit.
const collect = `
  import * as cp from "node:child_process";
  import { spyOn } from "bun:test";
  import { existsSync, readFileSync } from "node:fs";
  import { createResourcesReader } from "./src/lib/resources";
  const spawn = cp.spawn;
  let attempts = 0;
  spyOn(cp, "spawn").mockImplementation((command, args, options) => {
    if (!command.endsWith("/unshare")) return spawn(command, args, options);
    attempts++;
    return spawn("/bin/sh", ["-c", 'echo "unshare: write failed /proc/self/uid_map: Operation not permitted" >&2; exit 1'], options);
  });
  const reader = createResourcesReader(async () => { throw Error("in-process"); }, () => null, Date.now, undefined, {
    inProcess: false, readFiles: async () => [], readHostRecords: async () => [],
    workerLimits: { timeoutMs: 1500, closeTimeoutMs: 100, outputMaxBytes: 1024 },
  });
  const first = await reader.read(true);
  const marker = process.env.LLV_STATE_DIR + "/pids";
  const pids = existsSync(marker) ? readFileSync(marker, "utf8").trim().split(/\\s+/) : [];
  const survivors = pids.filter(pid => existsSync("/proc/" + pid));
  delete process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE;
  const next = await reader.read(true);
  console.log(JSON.stringify({ attempts, processes: pids.length, survivors, status: first.diagnostic.status,
    cause: first.diagnostic.failure?.cause, next: next.diagnostic.status, stale: next.payload.sessionsStale,
    memory: next.payload.system?.ramTotal, captured: next.payload.sessionsCapturedAt }));
`;

test.skipIf(process.platform !== "linux").each([
  { exit: "success", action: `echo '${observation}'; wait`, cause: undefined },
  { exit: "timeout", action: "wait", cause: "worker-timeout" },
  { exit: "output limit", action: "head -c 2048 /dev/zero; wait", cause: "worker-output-limit" },
  { exit: "crash", action: "exit 7", cause: "worker-exit" },
])("namespace refusal keeps supervision and reaps the worker and detached child on $exit", async ({ action, cause }) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "resource-refusal-"));
  const worker = path.join(directory, "worker");
  try {
    writeFileSync(worker, `#!/bin/sh
set -eu
cd "$LLV_STATE_DIR"
echo "$PPID $$" > pids
setsid sh -c 'trap "" TERM; echo $$ >> pids; touch ready; exec sleep 15' </dev/null >/dev/null 2>&1 &
while [ ! -f ready ]; do sleep 0.01; done
${action}
`, { mode: 0o700 });
    const child = Bun.spawn([process.execPath, "-e", collect], {
      env: { ...process.env, LLV_STATE_DIR: directory, LLV_RESOURCE_COLLECTOR_EXECUTABLE: worker },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, output, error] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    expect(code, error).toBe(0);
    const result = JSON.parse(output);
    expect(result, error).toMatchObject({ attempts: 1, processes: 3, survivors: [],
      status: cause ? "failed" : "complete", next: "complete", stale: false });
    expect(result.cause).toBe(cause);
    expect(result.memory).toBeGreaterThan(0);
    expect(result.captured).toBeString();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
