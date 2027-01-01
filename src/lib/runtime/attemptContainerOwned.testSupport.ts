import { spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { NAMESPACE_DIRECTORY_LIMIT } from "./attemptCleanupContainer";

/** Every directory with this name stands for closed data a container left
 * behind: the test process cannot list it, whoever runs the test. */
export const OWNED = "container-owned";
/** One another user owns and this user can read. */
export const FOREIGN = "foreign-owned";
/** One this user owns and closed: no container left it. */
export const CLOSED = "own-closed";
const TOOLS = ["sh", "find", "stat", "sort", "sha256sum", "wc", "tr", "du", "awk", "timeout", "readlink", "cat", "test", "grep", "echo", "sleep"];
type Operation = "remove" | "snapshot" | "measure" | "inspect" | "evidence";
export type EngineRun = { op: Operation; source: string; args: string[]; id: string };
/** When a hook runs, in the life of one removal container. */
export type Moment = "start" | "proven" | "authorized";

const operationOf = `(script => script.includes("DELEGATUS_REMOVAL_STARTED") ? "remove" : script.includes("du -skx") ? "measure"
  : script.includes('survey; printf') ? "snapshot" : script.includes("same; mounts; unlinked") ? "evidence" : "inspect")`;

/** A `docker` on PATH that keeps containers by ID and runs the cleanup scripts
 * themselves on the bound directory. Its image has no \`time\` program, as Debian
 * images do not. A started container outlives a killed client, as it does under
 * a daemon; \`rm\` takes an ID and refuses any other word. */
export function fakeEngine(root: string) {
  const bin = path.join(root, "bin"), image = path.join(root, "image"), tmp = path.join(root, "engine-tmp"), held = path.join(root, "containers");
  for (const directory of [bin, image, tmp, held]) fs.mkdirSync(directory);
  for (const tool of TOOLS) { const real = Bun.which(tool); if (real) fs.symlinkSync(real, path.join(image, tool)); }
  const log = path.join(root, "runs.ndjson"), removals = path.join(root, "rm.log"), config = path.join(root, "engine.json"), hooks = path.join(root, "hooks.log"), listings = path.join(root, "ps.ndjson");
  const settings = { images: ["fixture-image"], mounts: [] as string[], ancestor: null as string | null, daemon: true, fail: [] as string[],
    /** Names a deletion does not reach before it is cut short. */
    cut: null as string[] | null,
    /** Paths inside the tree that only the daemon sees as mounts, in these operations. */
    submounts: [] as string[], submountOps: ["remove"] as Operation[],
    createError: null as null | { code: number; stderr: string }, startError: null as null | { code: number; stderr: string; from: Operation },
    startDelayMs: 0, ignoreRm: false, oldEngine: false,
    /** The file containers read as the boot clock, in place of the kernel's. */
    uptime: null as string | null,
    /** The directory limit the scripts carry, in place of the real one. */
    directoryLimit: NAMESPACE_DIRECTORY_LIMIT,
    /** How many listings name a container that is gone when it is asked about. */
    vanishing: 0 };
  const configure = (next: Partial<typeof settings>) => fs.writeFileSync(config, JSON.stringify(Object.assign(settings, next)));
  configure({}); for (const file of [log, removals, hooks, listings]) fs.writeFileSync(file, "");
  const script = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), body, { mode: 0o700 });
  script("docker", `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), { spawn, spawnSync } = require("node:child_process");
const args = process.argv.slice(2), s = JSON.parse(fs.readFileSync(${JSON.stringify(config)}, "utf8")), held = ${JSON.stringify(held)};
const file = id => path.join(held, id), known = id => /^[a-f0-9]{64}$/.test(id) && fs.existsSync(file(id));
const die = (code, text) => { console.error(text); process.exit(code); };
if (!s.daemon) die(1, "permission denied while trying to connect to the docker API");
if (args[0] === "ps") {
  fs.appendFileSync(${JSON.stringify(listings)}, JSON.stringify(args) + "\\n");
  const label = args.find(arg => arg.startsWith("label="))?.slice(6);
  if (label) for (const id of fs.readdirSync(held)) { if (JSON.parse(fs.readFileSync(file(id), "utf8")).includes(label)) console.log(id); }
  else if (s.vanishing) { fs.writeFileSync(${JSON.stringify(config)}, JSON.stringify({ ...s, vanishing: s.vanishing - 1 })); console.log("222222222222"); }
  else if (s.mounts.length || s.ancestor) console.log("111111111111");
  process.exit(0);
}
if (args[0] === "inspect" && args.includes("222222222222")) die(1, "Error: No such object: 222222222222");
if (args[0] === "inspect") { console.log(JSON.stringify({ Id: "111111111111", Mounts: [...s.mounts, ...s.ancestor ? [s.ancestor] : []].map(Source => ({ Type: "bind", Source, Destination: "/data" })) })); process.exit(0); }
if (args[0] === "image") { if (s.images[0]) console.log(s.images[0]); process.exit(0); }
if (args[0] === "rm") {
  const id = args[args.length - 1]; fs.appendFileSync(${JSON.stringify(removals)}, id + "\\n");
  if (!known(id)) die(1, "Error response from daemon: No such container: " + id);
  if (s.ignoreRm) process.exit(0);
  try { process.kill(-Number(fs.readFileSync(file(id) + ".pid", "utf8")), "SIGKILL"); } catch {}
  fs.rmSync(file(id), { force: true }); process.exit(0);
}
if (args[0] === "create") {
  if (s.createError) die(s.createError.code, s.createError.stderr);
  if (s.oldEngine && args.some(arg => arg.includes("bind-recursive="))) die(125, "invalid argument for \\"--mount\\" flag: unexpected key 'bind-recursive' in 'bind-recursive=disabled'");
  const id = require("node:crypto").randomBytes(32).toString("hex");
  fs.writeFileSync(file(id), JSON.stringify(args)); console.log(id); process.exit(0);
}
if (args[0] !== "start" || !known(args[args.length - 1])) die(1, "unknown command");
const id = args[args.length - 1], run = JSON.parse(fs.readFileSync(file(id), "utf8"));
const source = /source=(.*?),target=/.exec(run[run.indexOf("--mount") + 1])[1], op = ${operationOf}(run[run.lastIndexOf("-c") + 1]);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ op, source, args: run, id }) + "\\n");
const hook = moment => {
  const name = path.join(${JSON.stringify(root)}, moment + ".sh");
  if (op !== "remove" || !fs.existsSync(name)) return;
  const done = spawnSync("/bin/sh", ["-e", name, source], { encoding: "utf8" });
  fs.appendFileSync(${JSON.stringify(hooks)}, JSON.stringify({ moment, status: done.status, stderr: done.stderr }) + "\\n");
};
if (s.startDelayMs && op === "remove") Bun.sleepSync(s.startDelayMs);
if (s.startError && op === s.startError.from) { fs.rmSync(file(id)); die(s.startError.code, s.startError.stderr); }
hook("start");
const mounts = file(id) + ".mountinfo";
fs.writeFileSync(mounts, "1 0 0:1 / / rw - overlay overlay rw\\n" + (s.submountOps.includes(op) ? s.submounts.map(name => "2 1 0:1 /x " + source + "/" + name + " rw - ext4 /dev/x rw\\n").join("") : ""));
const inner = run.slice(run.indexOf("--entrypoint") + 3).map(arg => arg.replaceAll("/tmp/", ${JSON.stringify(tmp + "/")}).replaceAll("/attempt", source).replaceAll("/survey", source)
  .replaceAll("/proc/self/mountinfo", mounts).replaceAll("/bin/sh", "sh")
  .replaceAll("-le ${NAMESPACE_DIRECTORY_LIMIT}", "-le " + s.directoryLimit).replaceAll("/proc/uptime", s.uptime ?? "/proc/uptime"));
if (s.fail.some(name => path.basename(source).includes(name))) inner.forEach((arg, index) => { inner[index] = arg.replace(/find \\S+ -xdev -depth -mindepth 1 ! -path \\S+ -delete/, "{ echo 'find: fixture I/O error' >&2; (exit 1); }"); });
if (s.cut) inner.forEach((arg, index) => { inner[index] = arg.replace(/(find \\S+ -xdev -depth -mindepth 1[^;]*?) -delete/, (_, search) => search + s.cut.map(name => " ! -path '" + source + "/" + name + "*'").join("") + " -delete; (exit 1)"); });
const child = spawn(${JSON.stringify(Bun.which("sh"))}, inner, { env: { PATH: ${JSON.stringify(image)} }, detached: true, stdio: ["pipe", "pipe", "inherit"] });
fs.writeFileSync(file(id) + ".pid", String(child.pid));
process.stdin.pipe(child.stdin); child.stdin.on("error", () => {});
let ready = 0, text = "";
child.stdout.on("data", chunk => {
  text += chunk;
  for (let end; (end = text.indexOf("\\n")) >= 0;) {
    const line = text.slice(0, end + 1); text = text.slice(end + 1);
    if (line === "DELEGATUS_READY\\n") hook(++ready === 1 ? "proven" : "authorized");
    process.stdout.write(line);
  }
});
child.on("close", (code, signal) => { process.stdout.write(text); try { fs.rmSync(file(id)); } catch {} process.exit(code ?? 137); });
`);
  // The host's own find and du meet the same refusal as this process.
  for (const tool of ["find", "du"]) script(tool, `#!/bin/sh
for arg do case "$arg" in /*) test -z "$target" && target=$arg;; esac; done
blocked=$(${Bun.which("find")} "$target" -type d \\( -name ${OWNED} -o -name ${CLOSED} \\) 2>/dev/null | head -1)
case "$*" in *"! -uid"*) ${Bun.which("find")} "$target" -path '*/${FOREIGN}*' ! -type d -print; case "$blocked" in */${OWNED}) echo "$blocked";; esac; exit 0;; esac
case "$*" in *-printf*) test -z "$blocked" || printf '%s\\0' 999 700 "$blocked"; exit 0;; esac
${Bun.which(tool)} "$@"; status=$?
test -z "$blocked" || exit 1
exit "$status"
`);
  const previous = { PATH: process.env.PATH, image: process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE };
  process.env.PATH = bin + path.delimiter + previous.PATH; delete process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE;
  const denied = (file: unknown) => {
    if (String(file).split(path.sep).some(name => name === OWNED || name === CLOSED)) throw Object.assign(new Error(`EACCES: permission denied, scandir '${String(file)}'`), { code: "EACCES" });
  };
  const opendir = fs.opendirSync.bind(fs), readdir = fs.readdirSync.bind(fs) as (...args: unknown[]) => unknown;
  const lstat = fs.lstatSync.bind(fs) as (...args: unknown[]) => fs.Stats | fs.BigIntStats | undefined;
  const mocks = [
    spyOn(fs, "opendirSync").mockImplementation(((file: string, options?: fs.OpenDirOptions) => { denied(file); return opendir(file, options); }) as typeof fs.opendirSync),
    spyOn(fs, "readdirSync").mockImplementation(((...args: unknown[]) => { denied(args[0]); return readdir(...args); }) as typeof fs.readdirSync),
    spyOn(fs, "lstatSync").mockImplementation(((...args: unknown[]) => {
      const stat = lstat(...args);
      if (stat && String(args[0]).split(path.sep).includes(FOREIGN)) (stat as { uid: unknown }).uid = typeof stat.uid === "bigint" ? BigInt(999) : 999;
      return stat;
    }) as typeof fs.lstatSync),
  ];
  const lines = <T>(file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as T);
  return { configure,
    /** `sh -e` runs the text with the bound directory as `$1`. */
    at: (moment: Moment, text: string) => fs.writeFileSync(path.join(root, `${moment}.sh`), text),
    hooks: () => lines<{ moment: Moment; status: number; stderr: string }>(hooks),
    /** Replaces one program of the image. */
    tool: (name: string, body: string) => { fs.rmSync(path.join(image, name), { force: true }); fs.writeFileSync(path.join(image, name), body, { mode: 0o700 }); },
    real: (name: string) => Bun.which(name, { PATH: previous.PATH ?? "" })!,
    /** Every question for the running containers. */
    listings: () => lines<string[]>(listings),
    runs: () => lines<EngineRun>(log), removed: () => fs.readFileSync(removals, "utf8").split("\n").filter(Boolean),
    pid: (id: string) => Number(fs.readFileSync(path.join(held, `${id}.pid`), "utf8")),
    restore: () => {
      for (const mock of mocks) mock.mockRestore();
      process.env.PATH = previous.PATH;
      if (previous.image !== undefined) process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE = previous.image;
    } };
}

/** Resolves once another process wrote the file. */
export function written(file: string) {
  return new Promise<void>(resolve => {
    const watcher = fs.watch(path.dirname(file), () => look()), look = () => { if (fs.existsSync(file)) { watcher.close(); resolve(); } };
    look();
  });
}

/** Stops this process's monotonic clock, and with it every timer of a second or
 * more, until the test moves it to the next of them. */
export function stoppedClock() {
  const origin = process.hrtime.bigint(), start = performance.now(), native = globalThis.setTimeout, clear = globalThis.clearTimeout;
  let at = 0;
  const timers = new Map<object, { at: number; run: () => void }>();
  const mocks = [
    spyOn(process.hrtime, "bigint").mockImplementation(() => origin + BigInt(Math.round(at * 1e6))),
    spyOn(performance, "now").mockImplementation(() => start + at),
    spyOn(globalThis, "setTimeout").mockImplementation(((run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
      if (ms < 1000) return native(run, ms, ...args);
      const handle = { unref: () => handle, ref: () => handle }; timers.set(handle, { at: at + ms, run: () => run(...args) });
      return handle;
    }) as unknown as typeof setTimeout),
    spyOn(globalThis, "clearTimeout").mockImplementation(((handle: object) => { if (!timers.delete(handle)) clear(handle as never); }) as typeof clearTimeout),
  ];
  return {
    next: () => {
      const [handle, timer] = [...timers].sort(([, a], [, b]) => a.at - b.at)[0]!;
      timers.delete(handle); const waited = timer.at - at; at = timer.at; timer.run(); return waited;
    },
    restore: () => { for (const mock of mocks) mock.mockRestore(); },
  };
}

/** A smaller engine for tests that script the container's side themselves.
 * `prove` and `remove` are JavaScript bodies over `fs`, `source` and `linked`;
 * they may call `refuse(code)`. */
export function scriptedEngine(file: string, { prove = "", remove }: { prove?: string; remove: string }) {
  const state = `${file}.containers`; fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require("node:fs"), args = process.argv.slice(2), state = ${JSON.stringify(state)};
if (args[0] === "ps" || args[0] === "rm") process.exit(0);
if (args[0] === "image") { console.log("fixture-image"); process.exit(0); }
if (args[0] === "create") { const id = require("node:crypto").randomBytes(32).toString("hex"); fs.writeFileSync(state + "/" + id, JSON.stringify(args)); console.log(id); process.exit(0); }
if (args[0] !== "start") process.exit(61);
const run = JSON.parse(fs.readFileSync(state + "/" + args[args.length - 1], "utf8")), at = run.lastIndexOf("-c"), op = ${operationOf}(run[at + 1]);
const source = /source=(.*?),target=/.exec(run[run.indexOf("--mount") + 1])[1], linked = run.slice(at + 5);
const say = text => fs.writeSync(1, text + "\\n"), refuse = code => { fs.writeSync(2, "DELEGATUS_HOLD:" + code + "\\n"); process.exit(75); };
say("DELEGATUS_BEGIN");
const prove = () => { ${prove} };
if (op === "snapshot") say("a".repeat(64));
else if (op === "measure") say("8\\t/attempt");
else if (op !== "remove") prove();
else (async () => {
  for await (const line of require("node:readline").createInterface({ input: process.stdin })) {
    if (line === "prove") { prove(); say("DELEGATUS_READY"); }
    if (line === "remove") { say("DELEGATUS_REMOVAL_STARTED"); ${remove}; say("DELEGATUS_RM_CPU:0.25"); process.exit(0); }
  }
  process.exit(75);
})();
`, { mode: 0o700 });
}
