import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { applyFilesDelta } from "@/lib/filesDelta";
import { stopFixtureProcess } from "@/lib/testing/fixtureProcess";
import {
  HANDOVER_LEFTOVER_AGE_MS, HANDOVER_LIMITS, HANDOVER_ROOT_ENV, dropHandover, handoverDirectory, isHandoverFile, writeHandover, writeHandoverSync,
} from "./filesResponseHandover";
import { buildFilesResponseInWorker, seatAgendaInWorker, shutdownFilesResponseWorker, type FilesResponseWorkerRuntime } from "./filesResponseWorker";

const WORKER_PATH = path.resolve(import.meta.dir, "../filesResponse.worker.ts");
const TMPFS = 0x01021994;
const memoryHere = process.platform === "linux" && (() => {
  try { const info = fs.statfsSync("/dev/shm"); return info.type === TMPFS && info.bavail * info.bsize > 2 * HANDOVER_LIMITS.filesystemReserveBytes; }
  catch { return false; }
})();

const states: string[] = [];
function scratch(): { state: string; results: string; memory: string } {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "llv-files-handover-"));
  states.push(state);
  const results = path.join(state, "files-response-results");
  return { state, results, memory: handoverDirectory(results, {}) ?? "" };
}
const runtimeFor = (state: string, extra: Record<string, string> = {}, workerPath = WORKER_PATH): FilesResponseWorkerRuntime => ({
  launch: { executable: process.execPath, workerPath },
  env: { ...process.env, NODE_ENV: "production" as const, LLV_STATE_DIR: state, HOME: path.join(state, "home"), XDG_CONFIG_HOME: path.join(state, "config"),
    TMPDIR: state, LLV_AGENT_REGISTRY_SQLITE: "off", LLV_FILES_RESPONSE_WORKER: "1", ...extra },
  timeoutMs: 30_000,
});
const catalog = (title: string) => ({ files: [], complete: true,
  projectCatalog: [{ project: "dir-atlas", displayName: title, smt: 1, conversations: 0 }, { project: "dir-other", displayName: "Інший", smt: 1, conversations: 0 }] });
const request = (title: string, summary = false) => ({ type: "project" as const, url: `http://127.0.0.1/api/files${summary ? "?view=summary" : ""}`,
  headers: [] as Array<[string, string]>, snapshot: catalog(title) as never, ...(summary ? { deltaScope: "a".repeat(40) } : {}) });
const names = (directory: string) => fs.existsSync(directory) ? fs.readdirSync(directory) : [];
const sha = (body: string) => `"${createHash("sha1").update(body).digest("hex")}"`;
/** Free disk space is the one field two builds of one state never share. */
const settled = (body: string) => body.replace(/"freeBytes":\d+/g, "\"freeBytes\":0");

async function stopWorker(): Promise<void> {
  const child = (globalThis as typeof globalThis & { __llvFilesResponseWorker?: { child: ChildProcess } | null }).__llvFilesResponseWorker?.child;
  shutdownFilesResponseWorker("test");
  if (child) await stopFixtureProcess(child);
}
afterEach(async () => {
  await stopWorker();
  for (const state of states.splice(0)) {
    const memory = handoverDirectory(path.join(state, "files-response-results"), {});
    if (memory) fs.rmSync(memory, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("the memory directory is private to the installation, and only the two paired directories are accepted", () => {
  const a = scratch(), b = scratch();
  if (process.platform === "linux") {
    expect(a.memory).toStartWith("/dev/shm/delegatus-files-");
    expect(a.memory).not.toBe(b.memory);
    expect(isHandoverFile(a.results, path.join(a.memory, "x.json"), {})).toBe(true);
    expect(isHandoverFile(a.results, path.join(b.memory, "x.json"), {})).toBe(false);
  }
  expect(handoverDirectory(a.results, { [HANDOVER_ROOT_ENV]: "" })).toBeNull();
  expect(isHandoverFile(a.results, path.join(a.results, "x.json"), {})).toBe(true);
  for (const outside of [path.join(a.state, "x.json"), path.join(a.results, "nested", "x.json"), path.join(a.results, "..", "x.json"), "/etc/passwd"])
    expect(isHandoverFile(a.results, outside, {})).toBe(false);
});

describe.skipIf(!memoryHere)("through memory", () => {
  test("a body and its delta reach the Viewer with no body in the state directory, and match what the disk path gives", async () => {
    const answers = [];
    for (const root of [undefined, ""]) {
      const { state, memory } = scratch();
      const runtime = runtimeFor(state, root === undefined ? {} : { [HANDOVER_ROOT_ENV]: root });
      const first = await buildFilesResponseInWorker(request("Атлас", true), runtime);
      const second = await buildFilesResponseInWorker(request("Атлас 2", true), runtime, first);
      expect(names(path.join(state, "files-response-results"))).toEqual([`delta-base-${"a".repeat(40)}.digests.json`]);
      expect(names(memory)).toEqual([]);
      for (const built of [first, second]) expect(built.etag).toBe(sha(built.body));
      expect(second.delta?.base).toBe(first.etag);
      expect(JSON.stringify(applyFilesDelta(JSON.parse(first.body), JSON.parse(second.delta!.body)))).toBe(second.body);
      answers.push([first.body, second.body].map(settled), settled(second.delta!.body).replace(/"[0-9a-f]{40}\\?"/g, ""));
      await stopWorker();
    }
    // The registry path is not in the body, so two installations give one text.
    expect(answers.slice(2)).toEqual(answers.slice(0, 2));
  }, 30_000);

  test("no body touches the state directory at all: one that cannot be written changes nothing", async () => {
    const { state, results, memory } = scratch();
    fs.writeFileSync(results, "a file where the directory would be");
    const built = await buildFilesResponseInWorker(request("Atlas"), runtimeFor(state));
    expect(built.etag).toBe(sha(built.body));
    expect(names(memory)).toEqual([]);
    await stopWorker();
    // The control: the same state fails when bodies go through it.
    await expect(buildFilesResponseInWorker(request("Atlas"), runtimeFor(state, { [HANDOVER_ROOT_ENV]: "" }))).rejects.toThrow();
  }, 30_000);

  test("a base and a seat agenda body travel through memory too", async () => {
    const { state, results, memory } = scratch();
    const runtime = runtimeFor(state);
    const base = await buildFilesResponseInWorker(request("Atlas", true), runtime);
    await buildFilesResponseInWorker(request("Newer", true), runtime);
    // The worker's newest base is "Newer": the certified one has to be handed over.
    const answered = await buildFilesResponseInWorker(request("Third", true), runtime, base);
    expect(answered.delta?.base).toBe(base.etag);
    fs.rmSync(results, { recursive: true, force: true });
    fs.writeFileSync(results, "");
    expect(await seatAgendaInWorker(answered.body, "dir-atlas", 1, runtime)).toMatchObject({ asks: [] });
    expect(names(memory)).toEqual([]);
  }, 30_000);

  test("a worker killed after writing and before answering leaves nothing in memory, and the next build works", async () => {
    const { state, memory } = scratch();
    const fake = path.join(state, "dies.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs"; import readline from "node:readline";
readline.createInterface({ input: process.stdin }).once("line", () => {
  fs.mkdirSync(${JSON.stringify(memory)}, { recursive: true, mode: 0o700 });
  fs.writeFileSync(${JSON.stringify(memory)} + "/" + process.pid + "-${randomUUID()}.json", "x".repeat(1000));
  fs.writeFileSync(${JSON.stringify(path.join(state, "wrote"))}, "");
  process.kill(process.pid, "SIGKILL");
});`);
    await expect(buildFilesResponseInWorker(request("Atlas"), runtimeFor(state, {}, fake))).rejects.toThrow("SIGKILL");
    expect(fs.existsSync(path.join(state, "wrote"))).toBe(true);
    expect(names(memory)).toEqual([]);
    expect(fs.existsSync(memory)).toBe(false);
    expect((await buildFilesResponseInWorker(request("Atlas"), runtimeFor(state))).etag).toMatch(/^"/);
  }, 30_000);

  test("a worker that dies the moment it has answered still delivers its body", async () => {
    const { state, memory } = scratch();
    const fake = path.join(state, "answers.mjs");
    fs.writeFileSync(fake, `import fs from "node:fs"; import readline from "node:readline";
readline.createInterface({ input: process.stdin }).once("line", line => {
  fs.mkdirSync(${JSON.stringify(memory)}, { recursive: true, mode: 0o700 });
  const file = name => ${JSON.stringify(memory)} + "/" + process.pid + "-" + name;
  const bodyFile = file("${randomUUID()}.json"), stray = file("${randomUUID()}.delta.json");
  fs.writeFileSync(bodyFile, JSON.stringify({ large: "x".repeat(8_000_000) })); fs.writeFileSync(stray, "{}");
  fs.writeSync(1, JSON.stringify({ id: JSON.parse(line).id, ok: true, result: { bodyFile, contentType: "application/json", etag: "probe", timing: "" } }) + "\\n");
  process.kill(process.pid, "SIGKILL");
});`);
    const built = await buildFilesResponseInWorker(request("Atlas"), runtimeFor(state, {}, fake));
    expect(built.body.length).toBeGreaterThan(8_000_000);
    const deadline = Date.now() + 5_000;
    while (fs.existsSync(memory) && names(memory).length && Date.now() < deadline) await Bun.sleep(10);
    expect(names(memory)).toEqual([]);
  }, 30_000);

  test("a Viewer killed before it reads its answer leaves nothing in memory", async () => {
    const { state, memory } = scratch();
    const viewer = path.join(state, "viewer.mjs");
    fs.writeFileSync(viewer, `import { spawn } from "node:child_process"; import fs from "node:fs";
const worker = spawn(process.execPath, [${JSON.stringify(WORKER_PATH)}], { cwd: ${JSON.stringify(process.cwd())}, stdio: ["pipe", "pipe", "ignore"] });
worker.stdout.once("data", chunk => {
  const { result } = JSON.parse(String(chunk));
  fs.writeFileSync(${JSON.stringify(path.join(state, "seen"))}, JSON.stringify([result.bodyFile, fs.existsSync(result.bodyFile), worker.pid]));
  process.kill(process.pid, "SIGKILL");
});
worker.stdin.write(${JSON.stringify(`${JSON.stringify({ id: "0", request: request("Atlas") })}\n`)});`);
    const run = spawnSync(process.execPath, [viewer], { env: runtimeFor(state).env, timeout: 20_000 });
    expect(run.signal).toBe("SIGKILL");
    const [bodyFile, existed] = JSON.parse(fs.readFileSync(path.join(state, "seen"), "utf8")) as [string, boolean, number];
    expect([path.dirname(bodyFile), existed]).toEqual([memory, true]);
    const deadline = Date.now() + 10_000;
    while (fs.existsSync(bodyFile) && Date.now() < deadline) await Bun.sleep(20);
    expect(fs.existsSync(bodyFile)).toBe(false);
  }, 30_000);

  test("what a killed pair left is removed by the next write once no reader can want it", async () => {
    const { results, memory } = scratch();
    const gone = spawn("true"); // a pid whose process has ended
    await new Promise(resolve => gone.once("close", resolve));
    fs.mkdirSync(memory, { mode: 0o700 });
    const leftover = (age: number) => {
      const file = path.join(memory, `${gone.pid}-${randomUUID()}.json`);
      fs.writeFileSync(file, "x");
      return { file, at: (Date.now() - age) / 1000 };
    };
    const old = leftover(0), young = leftover(0);
    const now = Date.now;
    Date.now = () => now() + HANDOVER_LEFTOVER_AGE_MS + 5_000;
    try {
      fs.utimesSync(young.file, Date.now() / 1000, Date.now() / 1000);
      const written = writeHandoverSync(results, `${process.pid}-${randomUUID()}.json`, "{}", {});
      expect(fs.existsSync(old.file)).toBe(false);
      expect(names(memory).sort()).toEqual([path.basename(young.file), path.basename(written)].sort());
    } finally { Date.now = now; }
  });

  test("the state disk takes over when memory has no room, and when a write to it fails half way", async () => {
    const { results, memory } = scratch();
    fs.mkdirSync(memory, { mode: 0o700 });
    const held = path.join(memory, `${process.pid}-${randomUUID()}.json`);
    fs.writeFileSync(held, "");
    fs.truncateSync(held, HANDOVER_LIMITS.totalBytes - 1); // sparse: it counts, and holds no memory
    for (const write of [writeHandoverSync, writeHandover]) {
      const name = `${process.pid}-${randomUUID()}.json`;
      expect(await write(results, name, "{}", {})).toBe(path.join(results, name));
      expect(fs.readFileSync(path.join(results, name), "utf8")).toBe("{}");
    }
    fs.rmSync(held);
    const half = (file: unknown, text: unknown) => {
      if (path.dirname(String(file)) !== memory) return false;
      fs.appendFileSync(String(file), String(text).slice(0, 1));
      return true;
    };
    const full = () => Object.assign(new Error("no space left"), { code: "ENOSPC" });
    const { writeFileSync } = fs, writeFile = fs.promises.writeFile;
    const spies = [
      spyOn(fs, "writeFileSync").mockImplementation(((...args: Parameters<typeof writeFileSync>) => {
        if (half(args[0], args[1])) throw full();
        writeFileSync(...args);
      }) as typeof writeFileSync),
      spyOn(fs.promises, "writeFile").mockImplementation((async (...args: Parameters<typeof writeFile>) => {
        if (half(args[0], args[1])) throw full();
        await writeFile(...args);
      }) as typeof writeFile),
    ];
    try {
      for (const write of [writeHandoverSync, writeHandover]) {
        const name = `${process.pid}-${randomUUID()}.json`;
        expect(await write(results, name, "{}", {})).toBe(path.join(results, name));
        expect(fs.readFileSync(path.join(results, name), "utf8")).toBe("{}");
        expect(fs.readdirSync(memory)).toEqual([]);
      }
    } finally { for (const spy of spies) spy.mockRestore(); }
    const taken = `${process.pid}-${randomUUID()}.json`;
    const file = await writeHandover(results, taken, "{}", {});
    expect(file).toBe(path.join(memory, taken));
    // Kept by a reader, dropped once nobody holds it.
    dropHandover(results, process.pid, {}, new Set([file]));
    expect(fs.existsSync(file)).toBe(true);
    dropHandover(results, process.pid, {});
    expect(fs.existsSync(memory)).toBe(false);
  });

  test("a directory another program opened up, or that is no memory, is never used", () => {
    const { state, results, memory } = scratch();
    fs.mkdirSync(memory);
    fs.chmodSync(memory, 0o755);
    const name = () => `${process.pid}-${randomUUID()}.json`;
    expect(path.dirname(writeHandoverSync(results, name(), "{}", {}))).toBe(results);
    fs.rmdirSync(memory);
    fs.symlinkSync(state, memory);
    expect(path.dirname(writeHandoverSync(results, name(), "{}", {}))).toBe(results);
    fs.unlinkSync(memory);
    if (fs.statfsSync(state).type !== TMPFS) expect(path.dirname(writeHandoverSync(results, name(), "{}", { [HANDOVER_ROOT_ENV]: state }))).toBe(results);
    expect(path.dirname(writeHandoverSync(results, name(), "{}", { [HANDOVER_ROOT_ENV]: path.join(state, "absent") }))).toBe(results);
    expect(fs.statSync(path.join(results, fs.readdirSync(results)[0]!)).mode & 0o777).toBe(0o600);
  });
});
