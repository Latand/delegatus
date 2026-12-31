import { spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";

/** Every directory with this name stands for data a container left behind:
 * the test process cannot list it, whoever runs the test. */
export const OWNED = "container-owned";
const TOOLS = ["sh", "find", "stat", "sort", "sha256sum", "wc", "du", "awk", "timeout", "basename", "dirname", "readlink", "cat", "test", "grep", "echo"];
export type EngineRun = { op: "remove" | "other"; source: string; args: string[] };

/** A `docker` on PATH that runs the cleanup scripts themselves on the bound
 * directory. Its image has no `time` program, as Debian images do not.
 * `before.sh`, when written, runs ahead of each removal. */
export function fakeEngine(root: string) {
  const bin = path.join(root, "bin"), image = path.join(root, "image"), tmp = path.join(root, "engine-tmp");
  for (const directory of [bin, image, tmp]) fs.mkdirSync(directory);
  for (const tool of TOOLS) { const real = Bun.which(tool); if (real) fs.symlinkSync(real, path.join(image, tool)); }
  const log = path.join(root, "runs.ndjson"), config = path.join(root, "engine.json"), before = path.join(root, "before.sh");
  const settings = { images: ["fixture-image"], mounts: [] as string[], daemon: true, fail: [] as string[] };
  const configure = (next: Partial<typeof settings>) => fs.writeFileSync(config, JSON.stringify(Object.assign(settings, next)));
  configure({}); fs.writeFileSync(log, "");
  const script = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), body, { mode: 0o700 });
  script("docker", `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), { spawnSync } = require("node:child_process");
const args = process.argv.slice(2), s = JSON.parse(fs.readFileSync(${JSON.stringify(config)}, "utf8"));
if (!s.daemon) { console.error("permission denied while trying to connect to the docker API"); process.exit(1); }
if (args[0] === "ps") { if (s.mounts.length) console.log("111111111111"); process.exit(0); }
if (args[0] === "inspect") { console.log(JSON.stringify({ Id: "111111111111", Mounts: s.mounts.map(Source => ({ Type: "bind", Source, Destination: "/data" })) })); process.exit(0); }
if (args[0] === "image") { if (s.images[0]) console.log(s.images[0]); process.exit(0); }
if (args[0] !== "run") process.exit(0);
const source = /source=(.*?),target=/.exec(args[args.indexOf("--mount") + 1])[1];
const remove = args.some(arg => arg.includes("DELEGATUS_REMOVAL_STARTED"));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ op: remove ? "remove" : "other", source, args }) + "\\n");
if (remove && s.fail.some(name => path.basename(source).includes(name))) { console.log("DELEGATUS_REMOVAL_STARTED"); console.error("find: fixture I/O error"); process.exit(1); }
if (remove && fs.existsSync(${JSON.stringify(before)})) spawnSync("/bin/sh", [${JSON.stringify(before)}, source]);
const inner = args.slice(args.indexOf("--entrypoint") + 3).map(arg => arg.replaceAll("/tmp/", ${JSON.stringify(tmp + "/")}).replaceAll("/attempt", source).replaceAll("/bin/sh", "sh"));
const run = spawnSync(${JSON.stringify(Bun.which("sh"))}, inner, { env: { PATH: ${JSON.stringify(image)} }, encoding: "utf8" });
process.stdout.write(run.stdout); process.stderr.write(run.stderr); process.exitCode = run.status ?? 1;
`);
  // The host's own find and du meet the same refusal as this process.
  for (const tool of ["find", "du"]) script(tool, `#!/bin/sh
for arg do case "$arg" in /*) test -z "$target" && target=$arg;; esac; done
blocked=$(${Bun.which("find")} "$target" -type d -name ${OWNED} | head -1)
case "$*" in *-printf*) test -z "$blocked" || printf '%s\\0' 999 700 "$blocked"; exit 0;; esac
${Bun.which(tool)} "$@"; status=$?
test -z "$blocked" || exit 1
exit "$status"
`);
  const previous = { PATH: process.env.PATH, image: process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE };
  process.env.PATH = bin + path.delimiter + previous.PATH; delete process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE;
  const denied = (file: unknown) => {
    if (String(file).split(path.sep).includes(OWNED)) throw Object.assign(new Error(`EACCES: permission denied, scandir '${String(file)}'`), { code: "EACCES" });
  };
  const opendir = fs.opendirSync.bind(fs), readdir = fs.readdirSync.bind(fs) as (...args: unknown[]) => unknown;
  const mocks = [
    spyOn(fs, "opendirSync").mockImplementation(((file: string, options?: fs.OpenDirOptions) => { denied(file); return opendir(file, options); }) as typeof fs.opendirSync),
    spyOn(fs, "readdirSync").mockImplementation(((...args: unknown[]) => { denied(args[0]); return readdir(...args); }) as typeof fs.readdirSync),
  ];
  return { configure, before: (text: string) => fs.writeFileSync(before, text),
    runs: () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as EngineRun),
    restore: () => {
      for (const mock of mocks) mock.mockRestore();
      process.env.PATH = previous.PATH;
      if (previous.image !== undefined) process.env.LLV_ATTEMPT_TEMP_CLEANUP_IMAGE = previous.image;
    } };
}
