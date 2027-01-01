import { readSummaryBootstrap } from "./summaryBootstrap";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { signalFixtureIdentity, stopFixtureProcess } from "@/lib/testing/fixtureProcess";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { applyFilesDelta } from "@/lib/filesDelta";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, type ChildProcess } from "node:child_process";

import {
  buildFilesResponseInWorker,
  runSeatSourceInWorker,
  drainFilesResponseWorker,
  FILES_PROJECTION_BUILD_TIMEOUT_MS,
  filesResponseWorkerPoolDiagnostics,
  filesResponseWorkerTimeoutMs,
  shutdownFilesResponseWorker,
  type FilesResponseWorkerRuntime,
} from "./filesResponseWorker";

import { handoverDirectory } from "./filesResponseHandover";

const WORKER_PATH = path.resolve(import.meta.dir, "../filesResponse.worker.ts");

/** What is left in the two directories bodies travel through. */
function handedOver(state: string): string[] {
  const results = path.join(state, "files-response-results");
  return [results, handoverDirectory(results)].flatMap(directory => directory && fs.existsSync(directory) ? fs.readdirSync(directory) : []);
}

test("files response worker bundles without request-scoped spawn deferral", async () => {
  const result = await Bun.build({
    entrypoints: [WORKER_PATH],
    target: "bun",
    plugins: [{
      name: "worker-server-boundary",
      setup(build) {
        build.onResolve({ filter: /(?:^|\/)spawnDeferral$/ }, () => {
          throw new Error("Request-scoped spawn deferral cannot enter the files response worker");
        });
        // Resolve source aliases even in a stage checkout under the Git directory.
        build.onResolve({ filter: /^@\// }, args => ({
          path: Bun.resolveSync(path.resolve(import.meta.dir, "../..", args.path.slice(2)), import.meta.dir),
        }));
        // Workers can use NextResponse; request-scoped after() is the boundary.
        build.onResolve({ filter: /^next\/server(?:\.js)?$/ }, args => ({ path: args.path, external: true }));
      },
    }],
  });
  expect(result.logs.filter(log => log.level === "error").map(log => log.message)).toEqual([]);
  expect(result.success).toBe(true);
});

function runtimeFor(stateDir: string, extra: Record<string, string> = {}): FilesResponseWorkerRuntime {
  return {
    launch: { executable: process.execPath, workerPath: WORKER_PATH },
    env: {
      ...process.env,
      NODE_ENV: "production" as const,
      LLV_STATE_DIR: stateDir,
      HOME: path.join(stateDir, "home"),
      XDG_CONFIG_HOME: path.join(stateDir, "config"),
      TMPDIR: stateDir,
      LLV_AGENT_REGISTRY_SQLITE: "off",
      LLV_FILES_RESPONSE_WORKER: "1",
      ...extra,
    },
    timeoutMs: 30_000,
  };
}

const request = {
  type: "project" as const,
  url: "http://127.0.0.1/api/files",
  headers: [] as Array<[string, string]>,
  snapshot: { files: [], projectCatalog: [], complete: true },
};

function expectEtagMatchesBody(result: { body: string; etag: string }): void {
  expect(result.etag).toBe(`"${createHash("sha1").update(result.body).digest("hex")}"`);
}

function bodyWithoutVolatileStorageFreeBytes(body: string): string {
  const parsed = JSON.parse(body) as { systemHealth: { storage: { writes: { freeBytes: number | null } } } };
  parsed.systemHealth.storage.writes.freeBytes = 0;
  return JSON.stringify(parsed);
}

function scratchState(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "llv-files-response-worker-"));
}

async function stopTestWorker(): Promise<void> {
  // The pool retains the original launch handle even after exit while inherited
  // stdio stays open. Its diagnostic PID can already belong to another process.
  const child = (globalThis as typeof globalThis & {
    __llvFilesResponseWorker?: { child: ChildProcess } | null;
  }).__llvFilesResponseWorker?.child;
  shutdownFilesResponseWorker("test");
  if (child) {
    await stopFixtureProcess(child);
    expect(child.exitCode !== null || child.signalCode !== null, "test worker was reaped before teardown returned").toBe(true);
  }
}

afterEach(async () => {
  await stopTestWorker();
  delete process.env.LLV_FILES_RESPONSE_WORKER_RSS_LIMIT_MB;
  delete process.env.LLV_FILES_RESPONSE_WORKER_IDLE_MS;
});

// Use the real pool and both call-site helpers. A descendant keeps stdout open
// after the root exits, so diagnostics retain the root PID through actual reuse.
for (const helperFile of ["./filesResponseWorker.test.ts", "../../app/api/files/route.test.ts"]) {
  test.skipIf(process.platform !== "linux")(`worker cleanup preserves a genuinely reused PID: ${helperFile}`, () => {
    const stateDir = scratchState();
    const program = `
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { captureProcessIdentity, processIdentityStatus } from ${JSON.stringify(new URL("../processIdentity.ts", import.meta.url).pathname)};
import { stopFixtureIdentity, stopFixtureProcess } from ${JSON.stringify(new URL("../testing/fixtureProcess.ts", import.meta.url).pathname)};
import { buildFilesResponseInWorker, filesResponseWorkerPoolDiagnostics, shutdownFilesResponseWorker } from ${JSON.stringify(new URL("./filesResponseWorker.ts", import.meta.url).pathname)};
const scratch = ${JSON.stringify(stateDir)};
process.env.LLV_STATE_DIR = scratch;
const fake = path.join(scratch, "linger-worker.mjs");
fs.writeFileSync(fake, \`import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline'; import {spawn} from 'node:child_process';
readline.createInterface({input:process.stdin}).once('line', line => {
  const {id} = JSON.parse(line);
  const child = spawn('/bin/sleep', ['30'], {stdio:['ignore','inherit','inherit']});
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR, 'descendant.json'), JSON.stringify({pid:child.pid}));
  const directory = path.join(process.env.LLV_STATE_DIR, 'files-response-results'); fs.mkdirSync(directory, {recursive:true});
  const bodyFile = path.join(directory, 'body.json'); fs.writeFileSync(bodyFile, '{}');
  process.stdout.write(JSON.stringify({id,ok:true,result:{bodyFile,contentType:'application/json',etag:'probe',timing:'0'}}) + String.fromCharCode(10), () => process.exit(0));
});\`);
await buildFilesResponseInWorker({type:'project',url:'http://127.0.0.1/api/files',headers:[]}, {
  launch:{executable:process.execPath,workerPath:fake},env:process.env,timeoutMs:2000,
});
const old = globalThis.__llvFilesResponseWorker.child;
if (old.exitCode === null) await new Promise(resolve => old.once('exit', resolve));
await Bun.sleep(30);
const descendant = captureProcessIdentity(JSON.parse(fs.readFileSync(path.join(scratch, 'descendant.json'), 'utf8')).pid);
let bystander;
try {
  if (filesResponseWorkerPoolDiagnostics().pid !== old.pid) throw new Error('pool did not retain exited root');
  fs.writeFileSync('/proc/sys/kernel/ns_last_pid', String(old.pid - 1));
  bystander = spawn('/bin/sleep', ['30'], {stdio:'ignore'});
  const other = captureProcessIdentity(bystander.pid);
  if (other.pid !== old.pid) throw new Error('real PID reuse did not occur');
  await stopFixtureProcess(old);
  if (processIdentityStatus(other) !== 'alive') throw new Error('original-handle control killed bystander');
  const source = fs.readFileSync(${JSON.stringify(new URL(helperFile, import.meta.url).pathname)}, 'utf8');
  const helper = source.slice(source.indexOf('async function stopTestWorker()'), source.indexOf('afterEach(async () =>'));
  const code = ts.transpileModule(helper, {compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.ESNext}}).outputText;
  const expect = (actual, message) => ({toBe(expected) {if (actual !== expected) throw new Error(message + ': ' + actual + ' !== ' + expected);}});
  const cleanup = new Function('filesResponseWorkerPoolDiagnostics', 'captureProcessIdentity', 'shutdownFilesResponseWorker', 'stopFixtureIdentity', 'stopFixtureProcess', 'processIdentityStatus', 'Bun', 'expect', code + '; return stopTestWorker;')(
    filesResponseWorkerPoolDiagnostics, captureProcessIdentity, shutdownFilesResponseWorker, stopFixtureIdentity, stopFixtureProcess, processIdentityStatus, Bun, expect,
  );
  await cleanup();
  if (processIdentityStatus(other) !== 'alive') throw new Error('worker cleanup killed recycled-PID bystander');
  fs.writeFileSync(fake, \`import readline from 'node:readline'; import fs from 'node:fs'; import path from 'node:path';
readline.createInterface({input:process.stdin}).on('line', line => {
  const {id} = JSON.parse(line);
  const bodyFile = path.join(process.env.LLV_STATE_DIR, 'files-response-results', 'live.json'); fs.writeFileSync(bodyFile, '{}');
  process.stdout.write(JSON.stringify({id,ok:true,result:{bodyFile,contentType:'application/json',etag:'probe',timing:'0'}}) + String.fromCharCode(10));
});\`);
  await buildFilesResponseInWorker({type:'project',url:'http://127.0.0.1/api/files',headers:[]}, {
    launch:{executable:process.execPath,workerPath:fake},env:process.env,timeoutMs:2000,
  });
  const live = globalThis.__llvFilesResponseWorker.child;
  const liveIdentity = captureProcessIdentity(live.pid);
  if (live.exitCode !== null || live.signalCode !== null) throw new Error('owned worker was not live');
  await cleanup();
  if (live.exitCode === null && live.signalCode === null) throw new Error('cleanup returned before owned worker exit');
  if (processIdentityStatus(liveIdentity) !== 'dead') throw new Error('cleanup did not reap owned live worker');
  if (processIdentityStatus(other) !== 'alive') throw new Error('live-worker cleanup killed bystander');
  console.log('recycled worker PID bystander survived');
} finally {
  if (bystander) await stopFixtureProcess(bystander);
  await stopFixtureIdentity(descendant);
  shutdownFilesResponseWorker('probe end');
}
`;
    try {
      const result = spawnSync("unshare", ["-Urpf", "--mount-proc", process.execPath, "-e", program], { encoding: "utf8", timeout: 7_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("recycled worker PID bystander survived");
    } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
  }, 10_000);
}

test("files response projection runs in an isolated worker process", async () => {
  const stateDir = scratchState();
  try {
    const result = await buildFilesResponseInWorker(request, runtimeFor(stateDir));
    expect(result.etag).toMatch(/^"[a-f0-9]{40}"$/);
    expect(result.contentType).toContain("application/json");
    expect(result.stateWrites).toEqual(JSON.parse(result.body).systemHealth.storage.writes);
    expect(result.stateDataWrites).toEqual(result.stateWrites);
    expect(JSON.parse(result.body)).toMatchObject({
      files: [],
      projectCatalog: [],
      flows: [],
      pipelines: [],
      workflows: [],
      tasks: [],
    });
  } finally {
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("files worker reads no unchanged lane payloads and replays one edit across a directory refresh", async () => {
  const { Database } = await import("bun:sqlite");
  const { buildPipeline, PIPELINES_SCHEMA_VERSION } = await import("@/lib/pipelines/store");
  const state = scratchState(), runtime = runtimeFor(state);
  const program = path.join(state, "observe.ts"), counter = path.join(state, "reads");
  const now = "2026-10-18T12:00:00Z";
  const pinnedPath = path.join(state, "pinned.jsonl");
  const effectiveRole = { roleId: null, engine: "codex", model: "gpt-6-astra", effort: "high", access: "read-write", promptScaffold: null } as const;
  const lanes = Array.from({ length: 8 }, (_, index) => {
    const lane = buildPipeline({ id: `read-check-${index}`, task: "Original", project: "fixture", repoDir: state,
      spec: "read-marker".repeat(512), srcPath: null, srcConversationId: null, now, state: "draft",
      stages: index === 1 ? [{ id: "build", kind: "run", prompt: "build", next: null, effectiveRole }] : [] });
    if (index === 1) lane.runs[0]!.attempts.push({
      n: 1, state: "passed", effectiveRole, launchId: null, conversationId: null, sessionId: null, agentPath: pinnedPath,
      paneId: null, flowId: null, startedAt: now, completedAt: now, input: null, activatedBy: null, output: null, verdict: null, error: null,
    });
    return index ? { ...lane, state: "closed", closedAt: now, cursor: null } : lane;
  });
  // Count payloads crossing SQLite in the actual child. Advance past the
  // directory TTL after every answer without sleeping or timing the worker.
  fs.writeFileSync(program, `
    import { Database } from "bun:sqlite";
    import fs from "node:fs";
    const seen = new WeakSet();
    let reads = 0, clock = Date.parse(${JSON.stringify(now)});
    Date.now = () => clock;
    const count = row => { if (row?.value_json?.includes("read-marker")) reads++; };
    for (const name of ["prepare", "query"]) {
      const open = Database.prototype[name];
      Database.prototype[name] = function(...args) {
        const statement = open.apply(this, args);
        if (seen.has(statement) || !this.filename.endsWith("state.sqlite")) return statement;
        seen.add(statement);
        for (const method of ["get", "all", "iterate"]) {
          const read = statement[method].bind(statement);
          Object.defineProperty(statement, method, { configurable: true, writable: true, value(...bindings) {
            const result = read(...bindings);
            if (method === "iterate") return (function*() { for (const row of result) { count(row); yield row; } })();
            if (method === "all") result.forEach(count);
            else count(result);
            return result;
          } });
        }
        return statement;
      };
    }
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (...args) => {
      fs.writeFileSync(${JSON.stringify(counter)}, String(reads));
      reads = 0;
      clock += 15000;
      return write(...args);
    };
    await import(${JSON.stringify(WORKER_PATH)});
  `);
  runtime.launch = { ...runtime.launch!, workerPath: program };
  fs.writeFileSync(path.join(state, "pipelines.json"), JSON.stringify({ schemaVersion: PIPELINES_SCHEMA_VERSION, pipelines: lanes }));
  const read = async (count: number, stateDetail: string | null) => {
    const { body } = await buildFilesResponseInWorker(request, runtime);
    const answer = JSON.parse(body);
    expect(answer.pipelinesError).toBeUndefined();
    expect(answer.pipelines).toMatchObject([{ task: "Original", stateDetail }]);
    expect(Number(fs.readFileSync(counter, "utf8"))).toBe(count);
  };
  const pinned = async (count: number, detail: string | null) => {
    const { body } = await buildFilesResponseInWorker({ ...request, url: request.url + "?path=" + encodeURIComponent(pinnedPath) }, runtime);
    expect(JSON.parse(body).pipelines).toMatchObject([{ task: "Original" }, { restored: true, stateDetail: detail }]);
    expect(Number(fs.readFileSync(counter, "utf8"))).toBe(count);
  };
  const change = (stateDetail: string, journal: boolean, index = 0) => {
    const peer = new Database(path.join(state, "state.sqlite"));
    try {
      peer.transaction(() => {
        peer.run("UPDATE state_collections SET revision=revision+1 WHERE collection='pipelines'");
        peer.run(`UPDATE state_rows SET value_json=json_set(value_json,'$.stateDetail',?), row_revision=row_revision+1
          WHERE collection='pipelines' AND row_key=?`, [stateDetail, lanes[index]!.id]);
        if (journal) peer.run(`INSERT INTO state_changes SELECT collection,revision,?,'upsert'
          FROM state_collections WHERE collection='pipelines'`, [lanes[index]!.id]);
      })();
    } finally { peer.close(); }
  };
  try {
    await read(lanes.length, null);
    await read(0, null);
    change("Edited", true);
    await read(1, "Edited");
    await read(0, "Edited");
    await pinned(1, null);
    await pinned(0, null);
    change("Updated pin", true, 1);
    await pinned(2, "Updated pin");
    await pinned(0, "Updated pin");
    change("Missing change", false);
    await read(lanes.length, "Missing change");
    await read(0, "Missing change");
    await drainFilesResponseWorker("restart lane reader");
    await read(lanes.length, "Missing change");
    await read(0, "Missing change");
  } finally { await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
}, 30_000);

/* #1814: production forked one ~1.2 GB worker every ten seconds because every
   build got its own process. A burst has to be served by one. */
test("a burst of rapid sequential projections is served by one worker process", async () => {
  const stateDir = scratchState();
  try {
    const before = filesResponseWorkerPoolDiagnostics().spawns;
    const results: Array<Awaited<ReturnType<typeof buildFilesResponseInWorker>>> = [];
    for (let index = 0; index < 6; index += 1) {
      results.push(await buildFilesResponseInWorker(request, runtimeFor(stateDir)));
    }
    const after = filesResponseWorkerPoolDiagnostics();
    expect(after.spawns - before).toBe(1);
    expect(after.builds).toBeGreaterThanOrEqual(6);
    expect(after.pid).not.toBeNull();
    for (const result of results) expectEtagMatchesBody(result);
  } finally {
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("concurrent projections are served by one worker process", async () => {
  const stateDir = scratchState();
  try {
    const before = filesResponseWorkerPoolDiagnostics().spawns;
    const results = await Promise.all(
      Array.from({ length: 6 }, () => buildFilesResponseInWorker(request, runtimeFor(stateDir))),
    );
    const after = filesResponseWorkerPoolDiagnostics();
    expect(after.spawns - before).toBe(1);
    expect(results).toHaveLength(6);
    for (const result of results) expectEtagMatchesBody(result);
    /* Each answer is read from its own body file and the file is removed, so
       two builds can never hand back the same one. */
    expect(new Set(results.map((result) => bodyWithoutVolatileStorageFreeBytes(result.body))).size).toBe(1);
  } finally {
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("normal RSS and idle cache hits keep one warm worker and retirement logs its cause", async () => {
  const stateDir = scratchState();
  process.env.LLV_FILES_RESPONSE_WORKER_RSS_LIMIT_MB = "1";
  process.env.LLV_FILES_RESPONSE_WORKER_IDLE_MS = "40";
  const logs: unknown[][] = [];
  const log = spyOn(console, "warn").mockImplementation((...args) => { logs.push(args); });
  let fakeNow = 1_000_000;
  const now = spyOn(Date, "now").mockImplementation(() => fakeNow);
  const timers = new Map<object, { run: () => void; due: number }>();
  const setTimer = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay = 0) => {
    const handle = { unref() {} };
    timers.set(handle, { run, due: fakeNow + Number(delay) });
    return handle;
  }) as never);
  const clearTimer = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: object) => { timers.delete(handle); }) as never);
  const advance = async (ms: number) => {
    const until = fakeNow + ms;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.due <= until).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      const [handle, timer] = next;
      timers.delete(handle);
      fakeNow = timer.due;
      timer.run();
      await Promise.resolve();
    }
    fakeNow = until;
  };
  try {
    const before = filesResponseWorkerPoolDiagnostics().spawns;
    await buildFilesResponseInWorker(request, runtimeFor(stateDir));
    const pid = filesResponseWorkerPoolDiagnostics().pid;
    expect(pid).not.toBeNull();
    await advance(61_000);
    await buildFilesResponseInWorker(request, runtimeFor(stateDir, { LLV_UNUSED_TEST_VALUE: "changed" }));
    expect(filesResponseWorkerPoolDiagnostics().pid).toBe(pid);
    expect(filesResponseWorkerPoolDiagnostics().spawns - before).toBe(1);
    shutdownFilesResponseWorker("explicit test shutdown");
    expect(logs).toContainEqual([`[files response worker] retired: explicit test shutdown`, { pid, rssBytes: expect.any(Number) }]);
  } finally {
    clearTimer.mockRestore();
    setTimer.mockRestore();
    now.mockRestore();
    log.mockRestore();
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

for (const quiet of [true, false]) {
  test(`normal viewer exit keeps its retirement reason with quiet=${quiet}`, async () => {
    const stateDir = scratchState();
    const previous = process.env.LLV_QUIET_DIAGNOSTICS;
    const log = spyOn(console, "info").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await buildFilesResponseInWorker(request, runtimeFor(stateDir));
      const child = (globalThis as typeof globalThis & { __llvFilesResponseWorker?: { child: ChildProcess } | null }).__llvFilesResponseWorker?.child;
      if (!child) throw new Error("fixture worker did not start");
      if (quiet) process.env.LLV_QUIET_DIAGNOSTICS = "1";
      else delete process.env.LLV_QUIET_DIAGNOSTICS;
      shutdownFilesResponseWorker("viewer exit");
      await stopFixtureProcess(child);
      expect(log).toHaveBeenCalledTimes(quiet ? 0 : 1);
      expect(warn).not.toHaveBeenCalled();
      expect(filesResponseWorkerPoolDiagnostics().lastRetirement).toBe("viewer exit");
    } finally {
      if (previous === undefined) delete process.env.LLV_QUIET_DIAGNOSTICS;
      else process.env.LLV_QUIET_DIAGNOSTICS = previous;
      log.mockRestore(); warn.mockRestore();
      await stopTestWorker();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
}

test("a worker that dies mid-build fails its build and the next one starts a fresh worker", async () => {
  const stateDir = scratchState();
  try {
    await buildFilesResponseInWorker(request, runtimeFor(stateDir));
    const running = filesResponseWorkerPoolDiagnostics();
    expect(running.pid).not.toBeNull();
    const identity = captureProcessIdentity(running.pid!);
    const pending = buildFilesResponseInWorker(request, runtimeFor(stateDir));
    signalFixtureIdentity(identity, "SIGKILL");
    await expect(pending).rejects.toThrow(/files response worker/);
    const recovered = await buildFilesResponseInWorker(request, runtimeFor(stateDir));
    expect(recovered.etag).toMatch(/^"[a-f0-9]{40}"$/);
    expect(filesResponseWorkerPoolDiagnostics().spawns).toBeGreaterThanOrEqual(running.spawns + 1);
  } finally {
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("v2 resident worker preserves the certified base across discarded builds and retirement", async () => {
  const { applyBoardDelta } = await import("@/lib/boardDelta");
  const stateDir = scratchState();
  const scoped = { ...request, url: "http://127.0.0.1/api/files?view=summary", deltaScope: "c".repeat(40), boardEpoch: "first" };
  try {
    const first = await buildFilesResponseInWorker(scoped, runtimeFor(stateDir));
    expect(JSON.parse(first.body).boardProtocol).toBe(2);
    const changed = structuredClone(scoped);
    changed.snapshot!.projectCatalog = [{ project: "new", conversations: 0, smt: 1 }] as never;
    const next = await buildFilesResponseInWorker(changed, runtimeFor(stateDir), first);
    expect(next.delta?.base).toBe(first.etag);
    expect(applyBoardDelta(JSON.parse(first.body), JSON.parse(next.delta!.body))).toEqual(JSON.parse(next.body));
    const unpublished = structuredClone(changed);
    unpublished.snapshot!.projectCatalog = [{ project: "discarded", conversations: 0, smt: 2 }] as never;
    await buildFilesResponseInWorker(unpublished, runtimeFor(stateDir), next);
    const certified = await buildFilesResponseInWorker(scoped, runtimeFor(stateDir), next);
    expect(certified.delta?.base).toBe(next.etag);
    expect(applyBoardDelta(JSON.parse(next.body), JSON.parse(certified.delta!.body))).toEqual(JSON.parse(certified.body));
    await stopTestWorker();
    const recovered = await buildFilesResponseInWorker(changed, runtimeFor(stateDir), certified);
    expect(recovered.delta?.base).toBe(certified.etag);
    expect(applyBoardDelta(JSON.parse(certified.body), JSON.parse(recovered.delta!.body))).toEqual(JSON.parse(recovered.body));
    const restarted = await buildFilesResponseInWorker({ ...changed, boardEpoch: "second" }, runtimeFor(stateDir), recovered);
    expect(restarted.etag).not.toBe(recovered.etag);
    expect(restarted.delta).toBeUndefined();
    const otherScope = await buildFilesResponseInWorker({ ...changed, deltaScope: "d".repeat(40) }, runtimeFor(stateDir), recovered);
    expect(otherScope.delta).toBeUndefined();
    expect(handedOver(stateDir)).toEqual([]);
  } finally {
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

for (const retirement of ["shutdown", "drained"] as const) {
  test(`v2 keeps a small delta from the certified ETag after ${retirement} retirement`, async () => {
    const { applyBoardDelta } = await import("@/lib/boardDelta");
    const stateDir = scratchState();
    const runtime = runtimeFor(stateDir);
    const scoped = (mtime: number) => ({
      ...request,
      url: "http://127.0.0.1/api/files?view=summary",
      deltaScope: "e".repeat(40), boardEpoch: "same-viewer",
      snapshot: {
        files: Array.from({ length: 20 }, (_, index) => ({
          path: `/sessions/session-${index}.jsonl`, root: "codex-sessions", name: `session-${index}`,
          project: "repo", title: "retained title ".repeat(1000), engine: "codex", kind: "session", fmt: "codex",
          parent: null, mtime: index === 0 ? mtime : 1, size: 1, activity: "recent", proc: null, pid: null,
          model: null, pendingQuestion: null, waitingInput: null,
        })),
        projectCatalog: [], complete: true,
      },
    });
    let retiredChild: ChildProcess | undefined;
    try {
      const before = filesResponseWorkerPoolDiagnostics().spawns;
      const first = await buildFilesResponseInWorker(scoped(1) as never, runtime);
      const child = (globalThis as typeof globalThis & { __llvFilesResponseWorker?: { child: ChildProcess } }).__llvFilesResponseWorker!.child;
      retiredChild = child;
      if (retirement === "drained") await drainFilesResponseWorker("drained");
      else shutdownFilesResponseWorker("shutdown");
      expect(filesResponseWorkerPoolDiagnostics().lastRetirement).toBe(retirement);
      expect(filesResponseWorkerPoolDiagnostics().pid).toBeNull();
      await stopFixtureProcess(child);
      delete process.env.LLV_FILES_RESPONSE_WORKER_RSS_LIMIT_MB;
      const next = await buildFilesResponseInWorker(scoped(2) as never, runtime, first);
      expect(filesResponseWorkerPoolDiagnostics().spawns - before).toBe(2);
      expect(next.delta?.base).toBe(first.etag);
      expect(Buffer.byteLength(next.delta!.body)).toBeLessThan(Buffer.byteLength(next.body) / 10);
      expect(applyBoardDelta(JSON.parse(first.body), JSON.parse(next.delta!.body))).toEqual(JSON.parse(next.body));
      expect(handedOver(stateDir)).toEqual([]);
    } finally {
      await stopTestWorker();
      if (retiredChild) await stopFixtureProcess(retiredChild);
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
}

/* #1994: the v1 delta from a scope's previous representation survives the
   worker being retired between two revisions. */
test("a retired worker still answers the next revision with a delta from its persisted base", async () => {
  const stateDir = scratchState();
  const deltaScope = "a".repeat(40);
  const entry = (name: string, mtime: number) => ({
    path: `/sessions/${name}.jsonl`, root: "codex-sessions", name, project: "repo", title: name, engine: "codex",
    kind: "session", fmt: "codex", parent: null, mtime, size: 1, activity: "recent", proc: null, pid: null,
    model: null, pendingQuestion: null, waitingInput: null,
  });
  const scoped = (mtime: number) => ({
    ...request,
    url: "http://127.0.0.1/api/files?view=summary",
    deltaScope,
    snapshot: { files: [entry("kept", 1), entry("changed", mtime)], projectCatalog: [], complete: true },
  });
  try {
    const first = await buildFilesResponseInWorker(scoped(1) as never, runtimeFor(stateDir));
    expect(first.delta).toBeUndefined();
    await stopTestWorker();

    const second = await buildFilesResponseInWorker(scoped(2) as never, runtimeFor(stateDir));
    expect(second.etag).not.toBe(first.etag);
    expect(second.delta?.base).toBe(first.etag);
    const delta = JSON.parse(second.delta!.body);
    expect(delta).toMatchObject({ v: 1, base: first.etag, etag: second.etag });
    expect(delta.rows).toEqual([["files", { count: 2, upsert: [["/sessions/changed.jsonl", expect.objectContaining({ mtime: 2 })]] }]]);

    const repeated = await buildFilesResponseInWorker(scoped(2) as never, runtimeFor(stateDir));
    expectEtagMatchesBody(repeated);
    if (repeated.delta) {
      expect(repeated.delta.base).toBe(second.etag);
      const repeatedDelta = JSON.parse(repeated.delta.body);
      expect(repeatedDelta.rows).toBeUndefined();
      expect(repeatedDelta.set).toBeUndefined();
      expect(repeatedDelta.unset).toBeUndefined();
      expect(repeatedDelta.entries).toEqual([[
        "systemHealth",
        { upsert: [["storage", expect.objectContaining({
          writes: expect.objectContaining({ state: "ok", since: null, freeBytes: expect.any(Number) }),
        })]] },
      ]]);
    }
    expect(handedOver(stateDir).filter((name) => !name.startsWith("delta-base-"))).toEqual([]);
  } finally {
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("a discarded worker build cannot replace the parent's certified delta base", async () => {
  const stateDir = scratchState();
  const scoped = { ...request, url: "http://127.0.0.1/api/files?view=summary", deltaScope: "b".repeat(40) };
  try {
    const first = await buildFilesResponseInWorker(scoped, runtimeFor(stateDir));
    const parent = JSON.parse(first.body);
    parent.parentOnly = "certified representation";
    const body = JSON.stringify(parent);
    const etag = `"${createHash("sha1").update(body).digest("hex")}"`;
    // This build updates the worker's persisted base but was never published
    // into the parent cache. The next delta must still start at the parent.
    await buildFilesResponseInWorker(scoped, runtimeFor(stateDir));
    const next = await buildFilesResponseInWorker(scoped, runtimeFor(stateDir), { body, etag });
    expect(next.delta?.base).toBe(etag);
    expect(applyFilesDelta(parent, JSON.parse(next.delta!.body))).toEqual(JSON.parse(next.body));
    expect(handedOver(stateDir).filter(name => !name.startsWith("delta-base-"))).toEqual([]);
  } finally { await stopTestWorker(); fs.rmSync(stateDir, { recursive: true, force: true }); }
});

/* The parent used to write its 84 MB copy of the previous body to a file for
   every build, for the worker to read back the body it had just built. */
test.each(["v1", "v2"] as const)("a %s build from the base this worker built names it by ETag and writes no base file", async protocol => {
  const stateDir = scratchState();
  const writes = spyOn(fs.promises, "writeFile");
  const scoped = { ...request, url: "http://127.0.0.1/api/files?view=summary", deltaScope: "9".repeat(40),
    ...(protocol === "v2" ? { boardEpoch: "named-base" } : {}) };
  const apply = async (base: string, delta: string) => protocol === "v2"
    ? (await import("@/lib/boardDelta")).applyBoardDelta(JSON.parse(base), JSON.parse(delta))
    : applyFilesDelta(JSON.parse(base), JSON.parse(delta));
  const baseFiles = () => writes.mock.calls.filter(([file]) => String(file).endsWith(".base.json")).length;
  try {
    const first = await buildFilesResponseInWorker(scoped, runtimeFor(stateDir));
    const spawns = filesResponseWorkerPoolDiagnostics().spawns;
    let previous = first;
    for (let round = 1; round <= 3; round++) {
      const changed = structuredClone(scoped);
      changed.snapshot.projectCatalog = [{ project: `round-${round}`, conversations: 0, smt: round }] as never;
      const next = await buildFilesResponseInWorker(changed, runtimeFor(stateDir), previous);
      expect(next.delta?.base).toBe(previous.etag);
      expect(await apply(previous.body, next.delta!.body)).toEqual(JSON.parse(next.body));
      previous = next;
    }
    expect(baseFiles()).toBe(0);
    expect(filesResponseWorkerPoolDiagnostics().spawns).toBe(spawns);
    expect(handedOver(stateDir).filter(name => !name.startsWith("delta-base-"))).toEqual([]);
  } finally {
    writes.mockRestore();
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test.each(["v1", "v2"] as const)("a %s summary build hands over its gzip once: none for a body the Viewer already holds, none for a full catalog", async protocol => {
  const stateDir = scratchState();
  const scoped = { ...request, url: "http://127.0.0.1/api/files?view=summary", deltaScope: "8".repeat(40),
    ...(protocol === "v2" ? { boardEpoch: "gzip" } : {}) };
  try {
    const first = await buildFilesResponseInWorker(scoped, runtimeFor(stateDir));
    expect(gunzipSync(first.gzip!).toString()).toBe(first.body);
    const again = await buildFilesResponseInWorker(scoped, runtimeFor(stateDir), first);
    // Free disk space is in the body, so a rebuild may differ from its base.
    if (again.etag === first.etag) expect(again.gzip).toBeUndefined();
    else expect(gunzipSync(again.gzip!).toString()).toBe(again.body);
    const changed = structuredClone(scoped);
    changed.snapshot.projectCatalog = [{ project: "інший", conversations: 0, smt: 1 }] as never;
    const next = await buildFilesResponseInWorker(changed, runtimeFor(stateDir), again);
    expect(gunzipSync(next.gzip!).toString()).toBe(next.body);
    expect((await buildFilesResponseInWorker(request, runtimeFor(stateDir))).gzip).toBeUndefined();
    expect(handedOver(stateDir).filter(name => !name.startsWith("delta-base-"))).toEqual([]);
  } finally {
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("a restarted worker finds a named v1 base on disk, and a torn one costs a body file, never a wrong delta", async () => {
  const stateDir = scratchState(), results = path.join(stateDir, "files-response-results");
  const writes = spyOn(fs.promises, "writeFile");
  const baseFiles = () => writes.mock.calls.filter(([file]) => String(file).endsWith(".base.json")).length;
  const build = (smt: number, previous?: { body: string; etag: string }) => buildFilesResponseInWorker({ ...request, url: "http://127.0.0.1/api/files?view=summary",
    deltaScope: "7".repeat(40), snapshot: { files: [], projectCatalog: [{ project: "fixture", conversations: 0, smt }] } as never }, runtimeFor(stateDir), previous);
  const expectDelta = (previous: { body: string; etag: string }, next: Awaited<ReturnType<typeof build>>) => {
    expect(next.delta?.base).toBe(previous.etag);
    expect(applyFilesDelta(JSON.parse(previous.body), JSON.parse(next.delta!.body))).toEqual(JSON.parse(next.body));
  };
  try {
    // The whole-body form an earlier version left behind.
    fs.mkdirSync(results, { recursive: true });
    fs.writeFileSync(path.join(results, `delta-base-${"7".repeat(40)}.json`), `"${"0".repeat(40)}"\n{}`);
    const first = await build(1);
    expect(first.delta).toBeUndefined();
    const stored = path.join(results, `delta-base-${"7".repeat(40)}.digests.json`);
    expect(fs.readdirSync(results)).toEqual([path.basename(stored)]);
    await stopTestWorker();
    const second = await build(2, first);
    expectDelta(first, second);
    expect(baseFiles()).toBe(0);
    await stopTestWorker();
    fs.writeFileSync(stored, fs.readFileSync(stored, "utf8").slice(0, -20));
    const third = await build(3, second);
    expectDelta(second, third);
    expect(baseFiles()).toBe(1);
  } finally {
    writes.mockRestore();
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}, 30_000);

test("a second route bundle recovers an evicted board base in the shared worker", async () => {
  const stateDir = scratchState();
  const modulePath = path.resolve(import.meta.dir, "filesResponseWorker.ts");
  const route = await import(`${modulePath}?board-route`) as typeof import("./filesResponseWorker");
  const { applyBoardDelta } = await import("@/lib/boardDelta");
  const scoped = { ...request, url: "http://127.0.0.1/api/files?view=summary", deltaScope: "a".repeat(40), boardEpoch: "shared" };
  const runtime = runtimeFor(stateDir);
  try {
    expect(route.buildFilesResponseInWorker).not.toBe(buildFilesResponseInWorker);
    const first = await buildFilesResponseInWorker(scoped, runtime);
    const started = filesResponseWorkerPoolDiagnostics().spawns;
    for (let i = 0; i < 5; i++) {
      await buildFilesResponseInWorker({ ...scoped, deltaScope: String(i).repeat(40) }, runtime);
    }
    const builds = filesResponseWorkerPoolDiagnostics().builds;
    const next = await route.buildFilesResponseInWorker({
      ...scoped, snapshot: { ...request.snapshot, projectCatalog: [{ project: "updated", conversations: 0, smt: 1 }] },
    }, runtime, first);
    expect(next.delta?.base).toBe(first.etag);
    expect(applyBoardDelta(JSON.parse(first.body), JSON.parse(next.delta!.body))).toEqual(JSON.parse(next.body));
    expect(filesResponseWorkerPoolDiagnostics()).toMatchObject({ spawns: started, builds: builds + 1 });
    expect(handedOver(stateDir).filter(name => name.endsWith(".base.json"))).toEqual([]);
  } finally {
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}, 30_000);

test("a worker that no longer holds the named base refuses before building and the parent resends it in a file", async () => {
  const stateDir = scratchState();
  const writes = spyOn(fs.promises, "writeFile");
  const deltaScope = "8".repeat(40);
  const scoped = { ...request, url: "http://127.0.0.1/api/files?view=summary", deltaScope };
  try {
    const first = await buildFilesResponseInWorker(scoped, runtimeFor(stateDir));
    /* Five other scopes push this one out of the worker's four kept bases,
       while the parent still records that this worker built it. */
    for (let other = 0; other < 5; other++) {
      await buildFilesResponseInWorker({ ...scoped, deltaScope: String(other).repeat(40) }, runtimeFor(stateDir));
    }
    const builds = filesResponseWorkerPoolDiagnostics().builds;
    const changed = structuredClone(scoped);
    changed.snapshot.projectCatalog = [{ project: "after-eviction", conversations: 0, smt: 1 }] as never;
    const next = await buildFilesResponseInWorker(changed, runtimeFor(stateDir), first);
    expect(next.delta?.base).toBe(first.etag);
    expect(applyFilesDelta(JSON.parse(first.body), JSON.parse(next.delta!.body))).toEqual(JSON.parse(next.body));
    expect(filesResponseWorkerPoolDiagnostics().builds - builds).toBe(1);
    expect(writes.mock.calls.filter(([file]) => String(file).endsWith(".base.json")).length).toBe(1);
    expect(handedOver(stateDir).filter(name => !name.startsWith("delta-base-"))).toEqual([]);
  } finally {
    writes.mockRestore();
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

/* #2072: the worker reads the persisted scan snapshot when its turn comes, and
   a later scan may have replaced the file by then. It reports the generation
   the file it read names, so the projection is dated by the rows it holds. */
test("a projection from the snapshot file reports the scan generation that file holds", async () => {
  const stateDir = scratchState();
  const snapshotFile = path.join(stateDir, "files-scan-snapshot.json");
  const snapshot = { files: [], projectCatalog: [], complete: true };
  try {
    fs.writeFileSync(snapshotFile, JSON.stringify({ version: 1, schemaVersion: 13, epoch: "e1", generation: 15, snapshot }));
    const fromFile = await buildFilesResponseInWorker({ ...request, snapshot: undefined, snapshotFile }, runtimeFor(stateDir));
    expect(fromFile.snapshotRead).toEqual({ epoch: "e1", generation: 15 });

    /* A file written before the scan named its generation dates nothing. */
    fs.writeFileSync(snapshotFile, JSON.stringify({ version: 1, schemaVersion: 13, snapshot }));
    const undated = await buildFilesResponseInWorker({ ...request, snapshot: undefined, snapshotFile }, runtimeFor(stateDir));
    expect(undated.snapshotRead).toBeUndefined();

    /* An inline snapshot is the caller's own; it knows what it sent. */
    const inline = await buildFilesResponseInWorker(request, runtimeFor(stateDir));
    expect(inline.snapshotRead).toBeUndefined();
  } finally {
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});


test("the production worker persists only a completed operator summary", async () => {
  const stateDir = scratchState();
  try {
    const runtime = runtimeFor(stateDir);
    await buildFilesResponseInWorker(request, runtime);
    expect(await readSummaryBootstrap(stateDir)).toBeNull();
    const summary = { ...request, url: "http://127.0.0.1/api/files?view=summary" };
    await buildFilesResponseInWorker({ ...summary, headers: [["x-llv-spawn-capability", "fixture-agent"]] }, runtime);
    expect(await readSummaryBootstrap(stateDir)).toBeNull();
    const result = await buildFilesResponseInWorker(summary, runtime);
    const restored = await readSummaryBootstrap(stateDir);
    expect(restored?.etag).toBe(result.etag);
    expect(Buffer.from(restored!.body).toString()).toBe(result.body);
    const scoped = { ...summary, deltaScope: "f".repeat(40), boardEpoch: "bootstrap-viewer" };
    const encoded = await buildFilesResponseInWorker(scoped, runtime);
    expect(JSON.parse(encoded.body).boardProtocol).toBe(2);
    const savedV2 = await readSummaryBootstrap(stateDir);
    expect(savedV2?.etag).toBe(encoded.etag);
    expect(Buffer.from(savedV2!.body).toString()).toBe(encoded.body);
    const changed = structuredClone(scoped);
    changed.snapshot.projectCatalog = [{ project: "after-bootstrap", conversations: 0, smt: 1 }] as never;
    const next = await buildFilesResponseInWorker(changed, runtime, encoded);
    expect(next.delta?.base).toBe(encoded.etag);
    const { applyBoardDelta } = await import("@/lib/boardDelta");
    expect(applyBoardDelta(JSON.parse(encoded.body), JSON.parse(next.delta!.body))).toEqual(JSON.parse(next.body));
    /* The startup copy is rewritten at most once per interval per scope. */
    expect((await readSummaryBootstrap(stateDir))?.etag).toBe(encoded.etag);
    await stopTestWorker();
    const every = runtimeFor(stateDir, { LLV_FILES_RESPONSE_PERSIST_INTERVAL_MS: "0" });
    const fresh = await buildFilesResponseInWorker(scoped, every);
    expect((await readSummaryBootstrap(stateDir))?.etag).toBe(fresh.etag);
    const after = await buildFilesResponseInWorker(changed, every, fresh);
    expect(after.etag).not.toBe(fresh.etag);
    expect((await readSummaryBootstrap(stateDir))?.etag).toBe(after.etag);
    /* Free disk bytes alone move the ETag and leave the saved board alone. */
    const ballast = path.join(stateDir, "ballast");
    let same = after;
    for (let round = 0; same.etag === after.etag && round < 20; round++) {
      fs.appendFileSync(ballast, Buffer.alloc(4 * 1024 * 1024, 1), { flush: true });
      same = await buildFilesResponseInWorker(changed, every, same);
    }
    expect(same.etag).not.toBe(after.etag);
    expect((await readSummaryBootstrap(stateDir))?.etag).toBe(after.etag);
    const moved = await buildFilesResponseInWorker(scoped, every, same);
    expect((await readSummaryBootstrap(stateDir))?.etag).toBe(moved.etag);
    /* The same holds without a delta scope, where the body is plain text. */
    await stopTestWorker();
    const first = await buildFilesResponseInWorker(summary, every);
    fs.appendFileSync(ballast, Buffer.alloc(4 * 1024 * 1024, 1), { flush: true });
    await buildFilesResponseInWorker(summary, every);
    expect((await readSummaryBootstrap(stateDir))?.etag).toBe(first.etag);
  } finally {
    await stopTestWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});


test("seat agenda worker preserves asks and ordering from the exact board representation", async () => {
  const { seatAgendaInWorker } = await import("./filesResponseWorker");
  const { seatAgendaAsks } = await import("@/lib/attention/seatAgenda");
  const state = scratchState();
  const now = Date.parse("2026-10-18T12:00:00Z") / 1000;
  const lane = (id: string, project: string) => ({ id, task: id, project, state: "needs_decision", createdAt: "2026-10-18T10:00:00Z", stateDetail: "waiting", stages: [], runs: [], cursor: null, attentionRoute: { key: `lane:${id}:lane-decision:none`, owner: "seat", seat: "seat-fixture" } });
  const body = { files: [], pipelines: [lane("first", "project-a"), lane("foreign", "elsewhere"), lane("second", "project-a")] };
  try {
    expect((await seatAgendaInWorker(JSON.stringify(body), "project-a", now, runtimeFor(state))).asks)
      .toEqual(seatAgendaAsks(body as never, now, "project-a"));
    expect((await seatAgendaInWorker(JSON.stringify(body), "project-a", now, runtimeFor(state))).asks.map(row => row.id)).toEqual(["first", "second"]);
    await drainFilesResponseWorker("restart agenda reader");
    expect((await seatAgendaInWorker(JSON.stringify(body), "project-a", now, runtimeFor(state))).asks)
      .toEqual(seatAgendaAsks(body as never, now, "project-a"));
    await expect(seatAgendaInWorker("{torn", "project-a", now, runtimeFor(state))).rejects.toThrow();
    expect((await seatAgendaInWorker(JSON.stringify({ files: [], pipelines: [] }), "project-a", now, runtimeFor(state))).asks).toEqual([]);
  } finally { await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
});


test("a seat agenda that names the board the worker built needs no body, and any other board comes from its body", async () => {
  const { seatAgendaInWorker } = await import("./filesResponseWorker");
  const { saveTasks } = await import("@/lib/tasks/store");
  const state = scratchState(), runtime = runtimeFor(state), at = "2026-10-18T12:00:00Z", now = Date.parse(at) / 1000 + 600;
  saveTasks(["task_first", "task_second"].map(id => ({ id, project: "fixture", text: `Check ${id}`, status: "blocked", placement: "unplaced", assignments: [],
    createdAt: at, updatedAt: at, hold: { kind: "resource", by: "agent", note: "Wait for memory", since: at } })), path.join(state, "tasks.json"));
  const scope = "f".repeat(40);
  const build = (conversations: number, previous?: { body: string; etag: string }) => buildFilesResponseInWorker({ ...request,
    url: "http://127.0.0.1/api/files?view=summary", deltaScope: scope, holdBoard: true,
    snapshot: { files: [], projectCatalog: [{ project: "fixture", conversations, smt: 1 }] } as never }, runtime, previous);
  const agenda = (body: string, board?: { scope: string; etag: string }) => seatAgendaInWorker(body, "fixture", now, runtime, "conversation_fixture", undefined, board);
  try {
    const first = await build(1);
    const phone = async (project = "fixture", boardScope = scope, lang: "en" | "uk" = "en", etag = first.etag) =>
      JSON.parse((await runSeatSourceInWorker({ type: "phone-cards", etag, project, status: "blocked", boardScope, lang }, runtime)).body);
    expect((await phone()).cards.map((row: { href: string }) => row.href).sort()).toEqual(["#task=task_first", "#task=task_second"]);
    // The rows are written in the reader's language, whatever the worker's own is.
    expect(JSON.stringify((await phone()).cards)).toContain("Wait for memory");
    expect((await phone("fixture", scope, "uk")).cards[0].rows).not.toEqual((await phone()).cards[0].rows);
    expect((await phone("foreign")).cards).toEqual([]);
    expect(await phone("fixture", "e".repeat(40))).toBeNull();
    const expected = await agenda(first.body);
    expect(expected.asks.map(row => row.id).sort()).toEqual(["task_first", "task_second"]);
    // The body is unreadable here, so only the held board can have answered.
    expect(await agenda("{unread", { scope, etag: first.etag })).toEqual(expected);
    expect(await agenda("{unread", { scope, etag: first.etag })).toEqual(expected);
    // A board this worker did not build last is read from the body given.
    await expect(agenda("{unread", { scope, etag: `"${"0".repeat(40)}"` })).rejects.toThrow();
    await expect(agenda("{unread", { scope: "e".repeat(40), etag: first.etag })).rejects.toThrow();

    const second = await build(2, first);
    expect(second.delta?.base).toBe(first.etag);
    expect(await phone()).toBeNull();
    expect((await phone("fixture", scope, "en", second.etag)).cards).toHaveLength(2);
    expect(await agenda("{unread", { scope, etag: second.etag })).toEqual(expected);
    // The replacement of a retired worker holds nothing: the body answers.
    await drainFilesResponseWorker("restart held board");
    expect(await phone()).toBeNull();
    expect(await agenda(second.body, { scope, etag: second.etag })).toEqual(expected);
    // It holds the base but, without the request to, no board.
    const third = await buildFilesResponseInWorker({ ...request, url: "http://127.0.0.1/api/files?view=summary", deltaScope: scope }, runtime, second);
    expect(await agenda(third.body, { scope, etag: third.etag })).toEqual(expected);
  } finally { await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
}, 30_000);


test.each(["deadline", "closed-check", "source-share", "timing", "owed-deferral"] as const)("seat source queue preserves peer ownership and records wait versus service: %s", async mode => {
  const { runSeatSourceInWorker } = await import("./filesResponseWorker");
  const { SeatTickWork } = await import("@/lib/monitor/seatTickWork");
  let work: InstanceType<typeof SeatTickWork> | undefined;
  const state = scratchState();
  const program = path.join(state, "held-worker.ts");
  fs.writeFileSync(program, String.raw`
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const state = process.env.LLV_STATE_DIR!;
process.stdin.on("end", () => process.exit(0));
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, request } = JSON.parse(line);
  if (request.type === "project") {
    fs.writeFileSync(path.join(state, "ready"), "ready");
    while (!fs.existsSync(path.join(state, "release"))) await new Promise(resolve => setTimeout(resolve, 2));
  } else {
    fs.appendFileSync(path.join(state, "dispatches"), "one\n");
    if (process.env.LLV_FIXTURE_SOURCE_TIMING === "1") {
      fs.writeFileSync(path.join(state, "source-ready"), "ready");
      while (!fs.existsSync(path.join(state, "source-release"))) await new Promise(resolve => setTimeout(resolve, 2));
    }
  }
  const directory = path.join(state, "files-response-results"); fs.mkdirSync(directory, { recursive: true });
  const bodyFile = path.join(directory, id + ".json"); fs.writeFileSync(bodyFile, "[]");
  process.stdout.write(JSON.stringify({ id, ok: true, result: { bodyFile, contentType: "application/json", etag: "", timing: "" }, rssBytes: 1 }) + "\n");
});
`);
  const runtime = { ...runtimeFor(state, mode === "timing" ? { LLV_FIXTURE_SOURCE_TIMING: "1" } : {}), launch: { executable: process.execPath, workerPath: program } };
  const peer = buildFilesResponseInWorker(request, runtime);
  let peerFailure: unknown;
  void peer.catch(error => { peerFailure = error; });
  try {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(path.join(state, "ready"))) {
      if (peerFailure) throw peerFailure;
      if (Date.now() >= deadline) throw new Error("worker readiness was not observed");
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    let now = 0, next = 0;
    const timers = new Map<number, { at: number; run: () => void }>();
    const advance = (delta: number) => {
      now += delta;
      for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.run(); }
    };
    const scheduler = {
      setTimeout: (run: () => void, delay: number) => { const id = ++next; timers.set(id, { at: now + delay, run }); return id; },
      clearTimeout: (id: unknown) => { timers.delete(id as number); },
    };
    work = new SeatTickWork("fixture", 400, () => now, scheduler);
    if (mode === "owed-deferral") {
      /* An answer the worker still owes nobody defers a plain seat read to the
         next check. The next check owes that read, and an owed read waits its
         turn in the queue instead of being deferred again. */
      const live = (globalThis as { __llvFilesResponseWorker?: { abandoned: Map<string, ReturnType<typeof setTimeout>> } }).__llvFilesResponseWorker!;
      const marker = setTimeout(() => {}, 60_000);
      live.abandoned.set("fixture-abandoned", marker);
      try {
        expect(await work.run(() => work!.source("workerAsks", async () => {
          await runSeatSourceInWorker({ type: "seat-reports", project: "fixture" }, runtime);
          return true;
        }, false))).toBe(false);
        expect(work.skippedSources.has("workerAsks")).toBe(true);
        // A check long enough that the five-second cap binds a plain read.
        const owedCheck = new SeatTickWork("fixture", 40_000, () => now, scheduler);
        owedCheck.owedSources = new Set(work.skippedSources);
        try {
          const owed = owedCheck.run(() => owedCheck.source("workerAsks", async () =>
            (await runSeatSourceInWorker({ type: "seat-reports", project: "fixture" }, runtime)).body, null));
          advance(5_001); // Past a plain read's five seconds, inside the owed quarter.
          expect(owedCheck.signal.aborted).toBe(false);
          fs.writeFileSync(path.join(state, "release"), "release");
          expect(await owed).toBe("[]");
          expect(owedCheck.skippedSources.size).toBe(0);
          expect(owedCheck.completedSources.has("workerAsks")).toBe(true);
        } finally { owedCheck.close(); }
      } finally { clearTimeout(marker); live.abandoned.delete("fixture-abandoned"); }
    } else if (mode === "timing") {
      const ready = new Promise<void>(resolve => {
        const watcher = fs.watch(state, (_, name) => { if (name === "source-ready") { watcher.close(); resolve(); } });
      });
      const queued = work.run(() => runSeatSourceInWorker({ type: "seat-reports", project: "fixture" }, runtime));
      advance(17);
      fs.writeFileSync(path.join(state, "release"), "release");
      await ready;
      advance(23);
      fs.writeFileSync(path.join(state, "source-release"), "release");
      await queued;
      expect(work.timings.snapshot().phases).toEqual([
        { phase: "files.seat-reports.queue", beginMs: 0, endMs: 17, cpuUs: expect.any(Number) },
        { phase: "files.seat-reports.service", beginMs: 17, endMs: 40, cpuUs: expect.any(Number) },
      ]);
    } else if (mode === "deadline") {
      await expect(runSeatSourceInWorker({ type: "seat-reports", project: "fixture" }, { ...runtime, timeoutMs: 50 })).rejects.toThrow("deadline");
    } else if (mode === "source-share") {
      expect(await work.run(() => work!.source("workerAsks", async () => {
        const queued = runSeatSourceInWorker({ type: "seat-reports", project: "fixture" }, runtime);
        advance(49);
        expect(work!.signal.aborted).toBe(false);
        advance(1); // Expire just the source's 50 ms allocation, while its peer holds the queue.
        await queued;
        return true;
      }, false))).toBe(false);
      expect(now).toBe(50);
      expect(work.skippedSources.has("workerAsks")).toBe(true);
      expect(work.signal.aborted).toBe(false);
    } else {
      const queued = work.run(() => runSeatSourceInWorker({ type: "seat-reports", project: "fixture" }, runtime));
      work.close();
      fs.writeFileSync(path.join(state, "release"), "release");
      await expect(queued).rejects.toThrow("seat project check ended");
    }
    expect(filesResponseWorkerPoolDiagnostics().pid).not.toBeNull();
    fs.writeFileSync(path.join(state, "release"), "release");
    expect((await peer).body).toBe("[]");
    expect((await runSeatSourceInWorker({ type: "seat-reports", project: "fixture" }, runtime)).body).toBe("[]");
    expect(fs.readFileSync(path.join(state, "dispatches"), "utf8")).toBe(mode === "timing" || mode === "owed-deferral" ? "one\none\n" : "one\n");
    if (mode === "closed-check" || mode === "source-share") {
      expect(work.timings.snapshot().phases.some(row => row.phase === "files.seat-reports.queue")).toBe(true);
      expect(work.timings.snapshot().phases.some(row => row.phase === "files.seat-reports.service")).toBe(false);
    }
  } finally { work?.close(); await stopTestWorker(); await peer.catch(() => undefined); fs.rmSync(state, { recursive: true, force: true }); }
}, 15_000);


test("seat liveness uses the certified inventory generation and observes replacements across reads and restart", async () => {
  const { runSeatSourceInWorker } = await import("./filesResponseWorker");
  const state = scratchState(), snapshotFile = path.join(state, "inventory.json");
  const runtime = runtimeFor(state);
  const query = { project: "fixture", stallAfterMs: 60_000, limit: 1 };
  const publish = (generation: number, title: string) => fs.writeFileSync(snapshotFile, JSON.stringify({ epoch: "fixture-epoch", generation,
    snapshot: { complete: true, projectCatalog: [], files: [{ root: "claude-projects", name: "worker", path: path.join(state, "worker.jsonl"),
      project: "fixture", title, kind: "session", engine: "claude", fmt: "claude", parent: null, mtime: Date.now() / 1000, size: 0,
      activity: "live", proc: null, pid: null, model: null }] } }));
  const read = async (generation: number) => JSON.parse((await runSeatSourceInWorker({ type: "seat-liveness", query,
    scan: { snapshotFile, epoch: "fixture-epoch", generation } }, runtime)).body) as Array<{ title: string }>;
  try {
    publish(1, "First inventory");
    expect((await read(1)).map(row => row.title)).toEqual(["First inventory"]);
    publish(2, "Replacement inventory");
    await expect(read(1)).rejects.toThrow("inventory changed");
    expect((await read(2)).map(row => row.title)).toEqual(["Replacement inventory"]);
    fs.writeFileSync(snapshotFile, "{torn");
    await expect(read(2)).rejects.toThrow();
    publish(3, "Recovered inventory");
    await drainFilesResponseWorker("restart inventory reader");
    expect((await read(3)).map(row => row.title)).toEqual(["Recovered inventory"]);
  } finally { await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
}, 15_000);


test("seat report worker persists outcomes once, filters foreign projects, and recovers after refusal and restart", async () => {
  const { runSeatSourceInWorker } = await import("./filesResponseWorker");
  const { buildPipeline, PIPELINES_SCHEMA_VERSION } = await import("@/lib/pipelines/store");
  const state = scratchState(), runtime = runtimeFor(state);
  runtime.env!.LLV_AGENT_REGISTRY_SQLITE = undefined;
  const at = "2026-10-18T12:00:00Z";
  const seat = { project: "fixture", seatEpoch: 1, conversationId: "conversation_fixture", path: null, mandate: "Run checks", state: "active",
    intent: { clientRequestId: "fixture-intent", mode: "existing" }, designatedAt: at, activatedAt: at };
  fs.writeFileSync(path.join(state, "orchestrator-seats.json"), JSON.stringify({ schemaVersion: 1, nextSeatEpoch: 2, seats: { fixture: seat }, pending: {} }));
  const lane = (id: string, project: string) => ({ ...buildPipeline({ id, task: "Check work", project, repoDir: state, stages: [], srcPath: null, srcConversationId: null, now: at, state: "draft" }),
    dismissedAt: at, dismissedBy: { kind: "manager", conversationId: "conversation_fixture", role: "orchestrator" } });
  fs.writeFileSync(path.join(state, "pipelines.json"), JSON.stringify({ schemaVersion: PIPELINES_SCHEMA_VERSION,
    pipelines: [lane("pipeline_first", "fixture"), lane("pipeline_foreign", "elsewhere"), lane("pipeline_second", "fixture")] }));
  const produce = () => runSeatSourceInWorker({ type: "seat-rule-reports", project: "fixture", at }, runtime);
  const read = async (project: string) => JSON.parse((await runSeatSourceInWorker({ type: "seat-reports", project }, runtime)).body);
  try {
    await expect(runSeatSourceInWorker({ type: "seat-rule-reports", project: "fixture", at: "invalid" }, runtime)).rejects.toThrow("invalid request");
    await produce();
    const first = await read("fixture");
    expect(first.reports).toHaveLength(2);
    expect(first.reports.map((row: { origin: { conversationId: string } }) => row.origin.conversationId)).toEqual(["conversation_fixture", "conversation_fixture"]);
    expect(first.reservedIds).toEqual([]);
    expect(await read("elsewhere")).toEqual({ reports: [], reservedIds: [], occupiedIds: [] });
    await produce();
    expect(await read("fixture")).toEqual(first);
    await drainFilesResponseWorker("restart report reader");
    expect(await read("fixture")).toEqual(first);
  } finally { await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
}, 15_000);

test("seat agenda worker is byte-identical to the unscoped projection across alias moves and requests", async () => {
  const { seatAgendaAsks } = await import("@/lib/attention/seatAgenda");
  const { needsYouAnswer } = await import("@/lib/attention/needsYouProjection");
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  const { seatReadBoard, SEAT_READ_NOW } = await import("@/lib/monitor/seatReads.fixture");
  const { runSeatSourceInWorker } = await import("./filesResponseWorker");
  const state = scratchState(), runtime = runtimeFor(state);
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = state;
  try {
    persistProjectAliases([{ source: "old", target: "current", displayName: "Fixture" }]);
    const body = seatReadBoard();
    const directory = path.join(state, "files-response-results");
    fs.mkdirSync(directory, { recursive: true });
    const bodyFile = path.join(directory, "fixture-agenda.json");
    fs.writeFileSync(bodyFile, JSON.stringify(body));
    for (const project of ["current", "moved", "foreign"]) {
      if (project === "moved") persistProjectAliases([{ source: "current", target: "moved", displayName: "Fixture" }]);
      // The reference reproduces the original full worker projection without
      // a scoped snapshot; the resident worker must see each later alias move.
      const forms = needsYouAnswer({ ...body, files: [] }, null, SEAT_READ_NOW, project, {
        tasks: body.tasks, pipelines: body.pipelines, dismissals: [], reports: null, admissions: [], unavailable: [], seatConversationId: "conversation_seat",
      }, { kinds: ["prototype", "lane-decision", "lane-review"], full: true }, "stale-first", { rows: Number.MAX_SAFE_INTEGER, bytes: Infinity });
      const expected = { asks: seatAgendaAsks(body, SEAT_READ_NOW, project), forms: { rows: forms.rows, count: forms.count, routedToSeat: forms.routedToSeat } };
      expect(expected.asks.length).toBeGreaterThan(0);
      expect(expected.forms.rows.length).toBeGreaterThan(0);
      const actual = await runSeatSourceInWorker({ type: "seat-agenda", bodyFile, project, now: SEAT_READ_NOW, seatConversationId: "conversation_seat" }, runtime);
      expect(actual.body).toBe(JSON.stringify(expected));
    }
    await expect(runSeatSourceInWorker({ type: "seat-agenda", bodyFile: path.join(state, "outside.json"), project: "current", now: SEAT_READ_NOW }, runtime))
      .rejects.toThrow("outside the worker result directory");
    await drainFilesResponseWorker("restart agenda reader");
    const restarted = await runSeatSourceInWorker({ type: "seat-agenda", bodyFile, project: "moved", now: SEAT_READ_NOW, seatConversationId: "conversation_seat" }, runtime);
    expect(JSON.parse(restarted.body).asks.length).toBeGreaterThan(0);
  } finally {
    await stopTestWorker();
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(state, { recursive: true, force: true });
  }
}, 30_000);

test.each(["STATE_ADMISSION_BUSY", "DEADLINE_EXCEEDED"] as const)("seat report worker preserves retryable source failure %s", async errorCode => {
  const { runSeatSourceInWorker } = await import("./filesResponseWorker");
  const { SeatTickWork } = await import("@/lib/monitor/seatTickWork");
  const state = scratchState();
  const program = path.join(state, "refusing-worker.mjs");
  fs.writeFileSync(program, `import { createInterface } from "node:readline";
    createInterface({ input: process.stdin }).on("line", line => {
      const { id } = JSON.parse(line);
      process.stdout.write(JSON.stringify({ id, ok: false, error: "report writer remains busy", errorCode: ${JSON.stringify(errorCode)} }) + "\\n");
    });`);
  const runtime = runtimeFor(state);
  runtime.launch = { ...runtime.launch!, workerPath: program };
  const work = new SeatTickWork("project-a", 10_000);
  try {
    await work.run(() => work.source("recordRuleReports", async () => {
      await runSeatSourceInWorker({ type: "seat-rule-reports", project: "project-a", at: "2026-10-28T10:00:00Z" }, runtime);
    }, undefined));
    expect(work.skippedSources.has("recordRuleReports")).toBe(true);
    expect(work.signal.aborted).toBe(false);
  } finally { work.close(); await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
});

/* Production killed the warm resident and then four or five cold successors in
   every seat check: a seat source's remaining budget was used as the worker's
   own cap. These two tests drive the real pool against a worker that can be
   held mid-answer. */
function heldSeatWorker(state: string): FilesResponseWorkerRuntime {
  const program = path.join(state, "held-seat-worker.ts");
  fs.writeFileSync(program, String.raw`
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const state = process.env.LLV_STATE_DIR!;
process.stdin.on("end", () => process.exit(0));
let queue = Promise.resolve();
createInterface({ input: process.stdin }).on("line", line => { queue = queue.then(async () => {
  const { id, request } = JSON.parse(line);
  if (request.type !== "project") {
    fs.appendFileSync(path.join(state, "dispatches"), "one\n");
    while (fs.existsSync(path.join(state, "hold"))) await new Promise(resolve => setTimeout(resolve, 2));
    if (fs.existsSync(path.join(state, "delay"))) await new Promise(resolve => setTimeout(resolve, Number(fs.readFileSync(path.join(state, "delay"), "utf8"))));
  }
  const directory = path.join(state, "files-response-results"); fs.mkdirSync(directory, { recursive: true });
  const bodyFile = path.join(directory, id + ".json"); fs.writeFileSync(bodyFile, JSON.stringify(request.type));
  process.stdout.write(JSON.stringify({ id, ok: true, result: { bodyFile, contentType: "application/json", etag: "", timing: "" }, rssBytes: 1 }) + "\n");
}); });
`);
  return { ...runtimeFor(state), launch: { executable: process.execPath, workerPath: program } };
}

function residentChild(): ChildProcess | undefined {
  return (globalThis as typeof globalThis & { __llvFilesResponseWorker?: { child: ChildProcess } | null }).__llvFilesResponseWorker?.child;
}

test("a seat source whose check budget expires leaves the resident worker alive for the next request", async () => {
  const { runSeatSourceInWorker } = await import("./filesResponseWorker");
  const { SeatTickWork } = await import("@/lib/monitor/seatTickWork");
  const { DeadlineExceededError } = await import("@/lib/deadline");
  const state = scratchState();
  const runtime = heldSeatWorker(state);
  const dispatches = () => fs.readFileSync(path.join(state, "dispatches"), "utf8").split("\n").filter(Boolean).length;
  const seat = async (budgetMs: number) => {
    const work = new SeatTickWork("fixture", budgetMs);
    try { return await work.run(() => runSeatSourceInWorker({ type: "seat-reports", project: "fixture" }, runtime)); }
    finally { work.close(); }
  };
  try {
    const before = filesResponseWorkerPoolDiagnostics().spawns;
    expect((await buildFilesResponseInWorker(request, runtime)).body).toBe('"project"');
    const child = residentChild()!;
    const pid = filesResponseWorkerPoolDiagnostics().pid;
    fs.writeFileSync(path.join(state, "hold"), "hold");

    await expect(seat(150)).rejects.toBeInstanceOf(DeadlineExceededError);
    await new Promise(resolve => setTimeout(resolve, 50)); // every timer armed for that deadline has fired
    expect(dispatches()).toBe(1);
    expect(filesResponseWorkerPoolDiagnostics().pid).toBe(pid);
    expect(child.exitCode === null && child.signalCode === null, "the resident worker is still running").toBe(true);

    /* The worker still owes the first answer: a second check waits for the
       next round and sends the worker nothing. */
    await expect(seat(5_000)).rejects.toBeInstanceOf(DeadlineExceededError);
    expect(dispatches()).toBe(1);

    /* The board's own request queues behind the held answer and is served by
       the same process once it finishes; the late answer is dropped. */
    const board = buildFilesResponseInWorker(request, runtime);
    fs.rmSync(path.join(state, "hold"));
    expect((await board).body).toBe('"project"');
    expect((await seat(5_000)).body).toBe('"seat-reports"');
    expect(dispatches()).toBe(2);
    expect(filesResponseWorkerPoolDiagnostics().pid).toBe(pid);
    expect(filesResponseWorkerPoolDiagnostics().spawns - before).toBe(1);
    expect(child.exitCode === null && child.signalCode === null, "one process served every request").toBe(true);
    expect(handedOver(state)).toEqual([]);
  } finally {
    fs.rmSync(path.join(state, "hold"), { force: true });
    await stopTestWorker();
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("seat sources with a sliver of their check left start one worker between them and stop none", async () => {
  const { runSeatSourceInWorker } = await import("./filesResponseWorker");
  const { SeatTickWork } = await import("@/lib/monitor/seatTickWork");
  const { DeadlineExceededError } = await import("@/lib/deadline");
  const state = scratchState();
  const runtime = heldSeatWorker(state);
  try {
    fs.writeFileSync(path.join(state, "hold"), "hold");
    const before = filesResponseWorkerPoolDiagnostics().spawns;
    for (let round = 0; round < 4; round += 1) {
      const work = new SeatTickWork("fixture", 100);
      try { await expect(work.run(() => runSeatSourceInWorker({ type: "seat-reports", project: "fixture" }, runtime))).rejects.toBeInstanceOf(DeadlineExceededError); }
      finally { work.close(); }
      await new Promise(resolve => setTimeout(resolve, 50)); // every timer armed for that deadline has fired
    }
    const child = residentChild()!;
    expect(filesResponseWorkerPoolDiagnostics().spawns - before).toBe(1);
    expect(child.exitCode === null && child.signalCode === null, "the one worker is still running").toBe(true);
    expect(fs.readFileSync(path.join(state, "dispatches"), "utf8")).toBe("one\n");
  } finally {
    fs.rmSync(path.join(state, "hold"), { force: true });
    await stopTestWorker();
    fs.rmSync(state, { recursive: true, force: true });
  }
});

/* A check every minute gives a source 1.5 s. A warm worker answers well
   inside that, and a refused source is skipped for the rest of the check. */
test("a seat source with a 1.5 s share is served by a warm worker that answers in 200 ms", async () => {
  const { runSeatSourceInWorker } = await import("./filesResponseWorker");
  const { SeatTickWork } = await import("@/lib/monitor/seatTickWork");
  const state = scratchState();
  const runtime = heldSeatWorker(state);
  const work = new SeatTickWork("fixture", 12_000);
  try {
    await buildFilesResponseInWorker(request, runtime);
    const pid = filesResponseWorkerPoolDiagnostics().pid;
    fs.writeFileSync(path.join(state, "delay"), "200");
    const answer = await work.run(() => work.source("reports", () => runSeatSourceInWorker({ type: "seat-reports", project: "fixture" }, runtime), null));
    expect(answer?.body).toBe('"seat-reports"');
    expect([...work.skippedSources]).toEqual([]);
    expect(filesResponseWorkerPoolDiagnostics().pid).toBe(pid);
  } finally {
    work.close();
    await stopTestWorker();
    fs.rmSync(state, { recursive: true, force: true });
  }
});


test("seat agenda worker returns operator forms beside routed asks with source facts and no conversation forms", async () => {
  const { seatAgendaInWorker } = await import("./filesResponseWorker");
  const state = scratchState();
  const now = Date.parse("2026-11-12T12:00:00Z") / 1000;
  const body = { files: [], tasks: [], pipelines: [], seatDecisions: Array.from({ length: 45 }, (_, n) => ({
    id: `prototype:round-${n}`, reviewId: `round-${n}`, project: "project-a", taskId: null, title: `Choice ${n}`, createdAt: "2026-11-10T12:00:00Z",
    source: { conversationId: "earlier-seat" }, target: { kind: "seat-decision", project: "project-a", reviewId: `round-${n}` },
  })) };
  try {
    const answer = await seatAgendaInWorker(JSON.stringify(body), "project-a", now, runtimeFor(state), "current-seat");
    expect(answer.asks).toEqual([]);
    expect(answer.forms.count).toBe(45);
    expect(answer.forms.rows).toHaveLength(45);
    expect(answer.forms.rows[0]!.evidence).toContainEqual(expect.objectContaining({ code: "earlier-seat", stale: false }));
    expect(answer.forms.rows.every(row => row.kind === "prototype")).toBe(true);
  } finally { await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
});


test("task form currency survives the real board summary and notice builders", async () => {
  const { prototypeTask } = await import("@/lib/voiceCompanion/prototypeRead.fixture");
  const { withPrototypeReviewSummaries, prototypeReviewNotices } = await import("@/lib/prototypeReview/read");
  const { boardSummaryLanes } = await import("@/lib/boardSummary");
  const { seatTickFormPage } = await import("@/lib/monitor/seatTickForms");
  const { emptySeatTickState } = await import("@/lib/monitor/types");
  const { DEFAULT_SEAT_TICK_POLICY, SEAT_TICK_WAKE_INTERVAL_MS } = await import("@/lib/monitor/seatTick");
  const { defaultSeatTickSettings, effectiveSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  const { seatAgendaInWorker } = await import("./filesResponseWorker");
  const state = scratchState();
  const task = prototypeTask("task-summary-form", "project-a");
  const round = task.prototypeReviews![0]!;
  round.source = { conversationId: "publishing-seat", pipelineId: "finished-lane", stageId: "design" };
  const attempt = { n: 1, historical: false, state: "passed", verdict: { status: "pass" }, startedAt: "2026-10-10T11:59:00.000Z",
    completedAt: "2026-10-10T12:00:01.000Z" };
  const lane = { id: "finished-lane", task: "Published design", state: "completed", cursor: null, project: "project-a",
    stages: [{ id: "design", kind: "run", next: null }], runs: [{ stageId: "design", attempts: [attempt] }],
    taskIds: [task.id], createdAt: attempt.startedAt, closedAt: attempt.completedAt };
  const now = Date.parse("2026-10-10T12:05:01.000Z");
  const body = { files: [], ...boardSummaryLanes([], [lane as import("@/lib/pipelines/types").Pipeline]),
    tasks: withPrototypeReviewSummaries([task], new Map(), now), prototypeReviewNotices: prototypeReviewNotices([task], now) };
  expect(body.tasks[0]).not.toHaveProperty("prototypeReviews");
  const wakeLine = (decisionForms: Awaited<ReturnType<typeof seatAgendaInWorker>>["forms"]) => seatTickFormPage({
    project: task.project, now, decisionForms, state: emptySeatTickState(), seat: null, pipelines: [], tasks: [],
    events: [], pullRequests: [], pullRequestsUnavailable: null, signals: [], ownLanes: [], children: [], childrenUnavailable: null,
    changeFingerprint: "fixture", policy: DEFAULT_SEAT_TICK_POLICY,
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(task.project), now, SEAT_TICK_WAKE_INTERVAL_MS),
  })?.rows[0]?.line;
  try {
    const result = await seatAgendaInWorker(JSON.stringify(body), "project-a", now / 1000, runtimeFor(state));
    expect(result.forms).toMatchObject({ count: 1, rows: [{ stale: false, subject: { reviewId: round.id }, evidence: [] }] });
    expect(wakeLine(result.forms)).toContain("| current |");

    const later = { ...attempt, n: 2, startedAt: "2026-10-10T12:01:00.000Z", completedAt: "2026-10-10T12:02:00.000Z" };
    lane.runs[0]!.attempts.push({ ...later, historical: true });
    const retained = { ...body, ...boardSummaryLanes([], [lane as import("@/lib/pipelines/types").Pipeline]) };
    const history = await seatAgendaInWorker(JSON.stringify(retained), "project-a", now / 1000, runtimeFor(state));
    expect(wakeLine(history.forms)).toContain("| current |");

    lane.runs[0]!.attempts.push({ ...later, n: 3, startedAt: "2026-10-10T12:03:00.000Z", completedAt: "2026-10-10T12:04:00.000Z" });
    lane.closedAt = lane.runs[0]!.attempts[2]!.completedAt;
    const retried = { ...body, ...boardSummaryLanes([], [lane as import("@/lib/pipelines/types").Pipeline]) };
    const moved = await seatAgendaInWorker(JSON.stringify(retried), "project-a", now / 1000, runtimeFor(state));
    expect(moved.forms.rows[0]).toMatchObject({ stale: true, subject: { reviewId: round.id },
      evidence: [{ code: "lane-moved-past", stale: true }] });
    expect(wakeLine(moved.forms)).toContain("| STALE: lane-moved-past");

    round.source.attempt = 1;
    lane.runs[0]!.attempts[2] = { ...later, n: 3, startedAt: round.createdAt };
    const readRound = (publishing = lane) => seatAgendaInWorker(JSON.stringify({
      ...body, ...boardSummaryLanes([], [publishing as import("@/lib/pipelines/types").Pipeline]),
      tasks: withPrototypeReviewSummaries([task], new Map(), now), prototypeReviewNotices: prototypeReviewNotices([task], now),
    }), task.project, now / 1000, runtimeFor(state));
    const tied = await readRound();
    expect(wakeLine(tied.forms)).toContain("| STALE: lane-moved-past");

    const repair = { ...lane,
      stages: [{ ...lane.stages[0]!, onFail: { to: "design-fix", maxRounds: 2, onExhausted: "park" } },
        { id: "design-fix", kind: "run", next: null }],
      runs: [{ stageId: "design", attempts: [{ ...attempt, state: "failed", verdict: { status: "fail" }, completedAt: round.createdAt }] },
        { stageId: "design-fix", attempts: [{ ...later, n: 1, startedAt: round.createdAt,
          activatedBy: { stageId: "design", attempt: 1, edge: "fail" } }] }],
    };
    expect(wakeLine((await readRound(repair)).forms)).toContain("| STALE: lane-moved-past");

    lane.runs[0]!.attempts[2]!.startedAt = "2026-10-10T12:00:00.090Z";
    const decisionAt = "2026-10-10T12:00:00.010Z";
    const delivery = { state: "failed" as const, clientMessageId: "saved-answer", conversationId: "seat",
      text: "Use the compact layout", failingSince: decisionAt };
    round.decision = {
      chosen: [1], answers: round.questions!.map(question => ({ questionId: question.id, options: [0] })),
      comment: "Use the compact layout", at: decisionAt, decidedBy: { kind: "operator" }, delivery,
    };
    const expectDeliveryPending = async () => {
      // The operator owes nothing here, so the count is zero while the row and its warning stay.
      const failed = await readRound();
      expect(failed.forms).toMatchObject({ count: 0, rows: [{
        id: `prototype-delivery:${round.id}`, stale: false, subject: { reviewId: round.id },
        evidence: [{ code: "undelivered", stale: false }],
      }] });
      expect(wakeLine(failed.forms)).toContain("| answered; delivery pending |");
    };
    await expectDeliveryPending();
    task.prototypeReviews!.push({
      ...round, id: "round-b", createdAt: "2026-10-10T12:00:00.090Z", source: { ...round.source, attempt: 3 },
      publicationKey: "fixture-publication-next", inputDigest: "fixture-digest-next",
      decision: {
        chosen: [2], answers: round.questions!.map(question => ({ questionId: question.id, options: [1] })),
        comment: "Use the spacious layout", at: "2026-10-10T12:00:00.100Z", decidedBy: { kind: "operator" },
        delivery: { state: "sent", clientMessageId: "next-answer", conversationId: "seat", text: "Use the spacious layout" },
      },
    });
    await expectDeliveryPending();
    for (const state of ["sent", "acknowledged"] as const) {
      round.decision.delivery = { ...delivery, state };
      expect((await readRound()).forms).toMatchObject({ count: 0, rows: [] });
    }
    task.prototypeReviews!.pop();
    delete round.decision;

    const { loadTasks, saveTasks } = await import("@/lib/tasks/store");
    const { dismissAttention } = await import("@/lib/attention/dismissals");
    const previous = loadTasks();
    const target = { kind: "prototype" as const, taskId: task.id, reviewId: round.id };
    try {
      saveTasks([task]);
      await dismissAttention(target, { kind: "operator", surface: "desktop" });
      const withdrawn = { ...body, tasks: withPrototypeReviewSummaries(loadTasks()) };
      const next = await seatAgendaInWorker(JSON.stringify(withdrawn), "project-a", now / 1000, runtimeFor(state));
      expect(next.forms.rows).toEqual([]);
    } finally { await dismissAttention(target, { kind: "operator", surface: "desktop" }, { undo: true }); saveTasks(previous); }
  } finally { await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
});

test("the seat agenda worker returns a task ask and the task carried by a due pause", async () => {
  const { seatAgendaInWorker } = await import("./filesResponseWorker");
  const state = scratchState();
  const now = Date.parse("2026-11-20T06:47:00Z");
  const since = new Date(now - 86_400_000).toISOString();
  const project = "project-a";
  const tasks = ["resumable", "paused"].map(id => ({
    id, project, text: `Check ${id}`, status: "blocked", placement: "unplaced", assignments: [],
    createdAt: since, updatedAt: since, hold: { kind: "resource", by: "agent", note: "Wait for memory", since },
  }));
  tasks.push({ ...tasks[0]!, id: "operator-access", hold: { kind: "operator", by: "operator", note: "Grant release access", since } });
  tasks.push({ ...tasks[1]!, id: "quota-paused" });
  const pipelines = [{ id: "due-pause", task: "Resume after the wait", project, taskIds: ["paused", "operator-access"],
    state: "paused", stages: [], runs: [], pausedAt: since, createdAt: since }];
  try {
    const quota = { ...pipelines[0]!, id: "ready-quota", taskIds: ["quota-paused", "operator-access"],
      pause: { reason: "Wait for quota", resumeCondition: { kind: "account-usage", engine: "codex", accountId: "fixture-account", window: "weekly", belowPercent: 70 } } };
    const result = await seatAgendaInWorker(JSON.stringify({ files: [], tasks, pipelines: [...pipelines, quota] }), project, now / 1000,
      runtimeFor(state), undefined, { quotaReadyLaneIds: [quota.id] });
    expect(result.asks).toEqual([expect.objectContaining({
      id: "resumable", waitingTaskIds: ["resumable"], label: expect.stringContaining("Verify the wait now"),
    })]);
    expect(result.pauseWaitingTasks).toEqual({ "due-pause": ["paused"], "ready-quota": ["quota-paused"] });
  } finally { await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
});

test("retained lanes share the seat agenda's prerequisite rows and live assignments", async () => {
  const { seatAgendaInWorker } = await import("./filesResponseWorker");
  const { buildPipeline } = await import("@/lib/pipelines/store");
  const { initializeStateCollections } = await import("@/lib/state/sqliteStateStore");
  const { isPipeline } = await import("@/lib/pipelines/storedRecord");
  const { laneRouteKey } = await import("@/lib/attention/routeTypes");
  const { seatReadBoard, SEAT_READ_AT, SEAT_READ_NOW } = await import("@/lib/monitor/seatReads.fixture");
  const state = scratchState(), runtime = runtimeFor(state);
  const project = "retained-fixture";
  const worker = { ...seatReadBoard(0).files[0]!, project, activity: "live" as const, proc: "running" as const,
    operatorAsk: undefined, attentionRoute: undefined };
  const assignment = { path: worker.path, conversationId: worker.conversationId, state: "linked" as const, panePid: null, error: null, at: SEAT_READ_AT };
  const task = (id: string, other: Partial<import("@/lib/tasks/types").BoardTask> = {}): import("@/lib/tasks/types").BoardTask => ({
    id, project, text: `Check ${id}`, status: "assigned", placement: "unplaced",
    assignments: [], updatedAt: SEAT_READ_AT, createdAt: SEAT_READ_AT, ...other,
  });
  const prerequisite = task("aabb0011", { assignments: [assignment] });
  const dependent = task("aabb0022", { status: "blocked", hold: { kind: "task", ref: prerequisite.id, note: "Until the prerequisite settles", since: SEAT_READ_AT, by: "agent" } });
  const working = task("aabb0033", { status: "blocked", assignments: [assignment], hold: { kind: "resource", note: "Wait for memory", since: SEAT_READ_AT, by: "agent" } });
  const acceptance = task("aabb0044", { status: "blocked", hold: { kind: "external", note: "Check the running build", since: SEAT_READ_AT, by: "agent" } });
  const delegated = task("aabb0055", { status: "blocked", hold: { kind: "external", note: "Follow the recorded decision", since: SEAT_READ_AT, by: "agent" } });
  const retained = (id: string, taskIds: string[]) => ({ ...buildPipeline({ id, task: "Earlier work", taskIds, project, repoDir: "/fixture/repo",
    stages: [{ kind: "run", id: "build", next: null, prompt: "Build the fixture",
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: SEAT_READ_AT }), cursor: null, state: "closed" as const, closedAt: SEAT_READ_AT, hiddenAt: SEAT_READ_AT });
  const historical = retained("retained-lane", [dependent.id, working.id, delegated.id]);
  const merged = { ...retained("retained-merged", [acceptance.id]), state: "completed" as const,
    merge: { gitOnly: true as const, state: "merged" as const, by: "outside" as const, repository: "fixture/repo",
      prNumber: null, policyChangedAt: SEAT_READ_AT, reviewedHead: "", chain: [], updates: [], seenChecks: [], head: null,
      headSeenAt: null, lastChecks: null, readAt: null, nextReadAt: null, requestedAt: SEAT_READ_AT, mergedHead: null, mergeCommit: null,
      method: null, mergedAt: SEAT_READ_AT, attempts: 0, reason: null, blockedAt: null, updatedAt: SEAT_READ_AT } };
  expect(isPipeline(historical)).toBe(true);
  expect(isPipeline(merged)).toBe(true);
  const parked: import("@/lib/pipelines/types").Pipeline = { ...retained("routed-lane", [delegated.id]), hiddenAt: null, closedAt: null, state: "needs_decision" };
  parked.attentionRoute = { key: laneRouteKey(parked, "lane-decision"), owner: "form", form: { taskId: delegated.id, reviewId: "open-round" } };
  try {
    initializeStateCollections(path.join(state, "state.sqlite"), ["pipelines", "pipelines_archive"].map(collection => ({
      collection, schemaVersion: 5, migrationId: "fixture", key: (lane: { id: string }) => lane.id,
      loadRecords: () => collection === "pipelines_archive" ? [historical, merged] : [],
    })));
    const body = { files: [worker], tasks: [prerequisite, dependent, working, acceptance, delegated], pipelines: [parked] };
    const read = (snapshot: typeof body) => seatAgendaInWorker(JSON.stringify(snapshot), project, SEAT_READ_NOW, runtime);
    expect((await read(body)).asks).toEqual([expect.objectContaining({ id: acceptance.id, label: expect.stringContaining("deployment_status") })]);
    const resumed = await read({ ...body, tasks: [{ ...prerequisite, status: "done" }, dependent, working, acceptance, delegated], files: [] });
    expect(resumed.asks).toEqual([
      expect.objectContaining({ id: dependent.id, label: expect.stringContaining("recorded prerequisite cleared") }),
      expect.objectContaining({ id: working.id, label: expect.stringContaining("Verify the wait now") }),
      expect.objectContaining({ id: acceptance.id, label: expect.stringContaining("deployment_status") }),
    ]);
  } finally { await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
});

test.each(["task", "pr", "postponed", "limit", "operator-form", "operator-seat-form", "operator-step"] as const)(
  "a dismissed lane leaves the %s wait with its prerequisite until it clears", async kind => {
    const { seatAgendaInWorker } = await import("./filesResponseWorker");
    const { emptyRepositoryEntry, updateForgeCache } = await import("@/lib/forge/cache");
    type BoardTask = import("@/lib/tasks/types").BoardTask;
    const state = scratchState();
    const project = "project-a";
    const repository = "fixture/repo";
    const now = Date.parse("2026-11-20T06:47:00Z");
    const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
    const since = at(-60);
    const base: BoardTask = { id: "held-task", project, text: "Wait for the prerequisite", status: "assigned", placement: "unplaced",
      assignments: [], createdAt: since, updatedAt: since };
    const prerequisite: BoardTask = { ...base, id: "open-prerequisite", status: "inbox" };
    const hold = { kind: kind.startsWith("operator-") ? "operator" : kind, by: "agent", since, note: "" } as NonNullable<BoardTask["hold"]>;
    const held: BoardTask = { ...base, hold };
    const pr = { number: 41, url: "https://github.com/fixture/repo/pull/41", headRefName: "fixture-change", createdAt: since, checkedAt: at(0), closes: [] };
    const storePr = (prState: "open" | "closed" | "merged") => updateForgeCache(cache => {
      cache.repositories[repository] = { ...emptyRepositoryEntry(), prs: { [pr.number]: { ...pr, state: prState } } };
    }, path.join(state, "forge-links.json"));
    if (kind === "task") hold.ref = prerequisite.id;
    if (kind === "pr") hold.ref = String(pr.number);
    if (kind === "postponed" || kind === "limit") hold.until = at(1);
    if (kind === "operator-form") {
      hold.ref = "fixture-round";
      held.prototypeReview = { latestReviewId: hold.ref, waitingReviewId: hold.ref, createdAt: since, title: "Choose an option", rounds: 1 };
    }
    if (kind === "operator-seat-form") hold.ref = "seat-round";
    if (kind === "operator-step") {
      hold.ref = "choose-setting";
      held.steps = [{ id: hold.ref, text: "Choose a setting", state: "open", ref: "linked-step" }];
    }
    const pipeline = { id: "dismissed-lane", task: "Earlier work", project, taskIds: [held.id],
      state: "needs_decision", stages: [], runs: [], dismissedAt: at(-1), createdAt: since };
    const seatNotice = { id: "prototype:seat-round", project, taskId: null, reviewId: "seat-round", title: "Choose an option",
      createdAt: since, target: { kind: "seat-decision", project, reviewId: "seat-round" } } as const;
    let seatDecisions: import("@/lib/prototypeReview/types").PrototypeReviewNotice[] = kind === "operator-seat-form" ? [seatNotice] : [];
    let linkedLane = { id: "linked-step", task: "Linked step", project, taskIds: [held.id], state: "running", stages: [], runs: [], createdAt: since };
    const read = (clock: number) => seatAgendaInWorker(JSON.stringify({
      files: [], tasks: [held, prerequisite], pipelines: [pipeline, ...(kind === "operator-step" ? [linkedLane] : [])], seatDecisions,
      workLinks: { pipelines: {}, tasks: { [held.id]: { repository, links: [], noPr: false } } },
    }), project, clock / 1000, runtimeFor(state));
    try {
      if (kind === "pr") storePr("open");
      expect((await read(now)).asks).toEqual([]);
      if (kind === "task") prerequisite.status = "done";
      if (kind === "pr") {
        hold.ref = "https://github.com/fixture/other-repo/pull/41";
        expect((await read(now)).asks).toEqual([expect.objectContaining({
          id: held.id, label: expect.stringContaining("its lane wait was dismissed"),
        })]);
        hold.ref = pr.url;
        expect((await read(now)).asks).toEqual([]);
        storePr("closed");
        expect((await read(now)).asks).toEqual([expect.objectContaining({
          id: held.id, label: expect.stringContaining("recorded prerequisite cleared"),
        })]);
        storePr("merged");
        expect((await read(now)).asks).toEqual([expect.objectContaining({
          id: held.id, label: expect.stringContaining("recorded prerequisite cleared"),
        })]);
      }
      if (kind === "operator-form") {
        held.prototypeReview!.waitingReviewId = null;
        held.prototypeReview!.decision = { at: at(1), chosen: [], comment: "", delivery: "sent" };
      }
      if (kind === "operator-seat-form") seatDecisions = [];
      if (kind === "operator-step") linkedLane = { ...linkedLane, state: "completed" };
      const reason = kind === "operator-form" ? "answered the task’s decision form"
        : kind === "operator-seat-form" ? "no longer points to a published form or open step" : "recorded prerequisite cleared";
      expect((await read(now + 120_000)).asks).toEqual([expect.objectContaining({
        id: held.id, waitingTaskIds: [held.id], label: expect.stringContaining(reason),
      })]);
    } finally { await stopTestWorker(); fs.rmSync(state, { recursive: true, force: true }); }
  },
);

test("a cold project build gets a longer cap than a seat source read, and a runtime's own cap governs both", () => {
  const seat = { type: "seat-reports" as const, project: "fixture" };
  expect(filesResponseWorkerTimeoutMs(request, {})).toBe(FILES_PROJECTION_BUILD_TIMEOUT_MS);
  expect(filesResponseWorkerTimeoutMs(seat, {})).toBe(60_000);
  expect(FILES_PROJECTION_BUILD_TIMEOUT_MS).toBeGreaterThan(60_000);
  expect(filesResponseWorkerTimeoutMs(request, { timeoutMs: 50 })).toBe(50);
  expect(filesResponseWorkerTimeoutMs(seat, { timeoutMs: 50 })).toBe(50);
});
