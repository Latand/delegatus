import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { openedAt } from "./localFile";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pictureStamp } from "@/lib/reportMedia/lookup";

const drivers = new Map<string, readonly [string, string]>([
  ["board", ["src/components/kanban/kanbanBoard.browser.test.tsx", "LLV_KANBAN_BROWSER_TEST"]],
  ["phone", ["src/components/mobile/issue1671Evidence.browser.test.tsx", "LLV_SWIPE_BROWSER_TEST"]],
  ["conversation", ["src/components/conversation/conversationWindow.browser.test.tsx", "LLV_CONVERSATION_BROWSER_TEST"]],
  ["geometry", ["scripts/capture-board-geometry.ts", ""]],
] as const);

type Output = { file: string; digest: string; stamp: string; build: string; bundle: string; producer: string };
const hash = /^[a-f0-9]{64}$/;

/** The existing drivers run from an export by object id. Everything they
 * report, including build and bundle, is untrusted collection metadata. */
export async function runPinnedDriver(driver: string, filter: string, revision: string, evidence: string) {
  const selected = drivers.get(driver);
  if (!selected || !filter.trim() || filter.startsWith("-") || filter.length > 256 || /[\r\n\0]/.test(filter) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new Error("invalid evidence driver");
  const [entry, gate] = selected;
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "material-"));
  const root = path.join(temp, "src");
  const archive = path.join(temp, "source.tar");
  // createCaptureDirectory refuses a temp root containing HOME or the
  // repository. Keep all three as siblings under this invocation's root.
  const home = path.join(temp, "home");
  const scratch = path.join(temp, "tmp");
  const destination = path.join(evidence, "render-" + randomUUID());
  const env: NodeJS.ProcessEnv = { NODE_ENV: "production", PATH: process.env.PATH, HOME: home, TMPDIR: scratch, XDG_CONFIG_HOME: path.join(home, "config"),
    LLV_STATE_DIR: path.join(home, "state"), NEXT_TELEMETRY_DISABLED: "1", CHROME_BIN: process.env.CHROME_BIN,
    GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
  const observations: Output[] = [];
  const run = (command: string, args: string[], cwd: string, capture?: NodeJS.ProcessEnv) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(command, args, { cwd, env: { ...env, ...capture }, timeout: 900_000,
        stdio: ["ignore", "inherit", "inherit", capture ? "pipe" : "ignore"] });
      let tail = "", malformed = false;
      child.stdio[3]?.on("data", (chunk: Buffer) => {
        if (malformed) return;
        try {
          const lines = (tail + chunk.toString("ascii")).split("\n");
          tail = lines.pop()!;
          if (tail.length > 8192) throw new Error();
          for (const line of lines) {
            const row = JSON.parse(Buffer.from(line, "base64").toString("utf8"));
            if (observations.length >= 4096 || typeof row.file !== "string" || row.file.length > 2048
              || !path.isAbsolute(row.file) || path.resolve(row.file) !== row.file || !row.file.startsWith(temp + path.sep)
              || !["screenshot", "playwright", "screencast"].includes(row.producer)
              || ![row.digest, row.stamp, row.build, row.bundle].every(value => typeof value === "string" && hash.test(value))
              || row.build !== capture?.LLV_RENDER_BUILD) throw new Error();
            observations.push(row);
          }
        } catch { malformed = true; }
      });
      child.once("error", reject);
      child.once("close", code => {
        if (code !== 0 || malformed || tail) reject(new Error("evidence driver failed or returned an invalid capture"));
        else resolve();
      });
    });
  try {
    await fs.mkdir(home);
    await fs.mkdir(scratch);
    await fs.mkdir(root);
    await run("git", ["archive", "--format=tar", "--output=" + archive, revision], process.cwd());
    const hashInput = createHash("sha256").update(JSON.stringify([driver, revision, filter]));
    for await (const chunk of createReadStream(archive)) hashInput.update(chunk);
    const build = hashInput.digest("hex");
    await run("tar", ["-xf", archive], root);
    // Resolve build dependencies in the private tree. Driver writes (for
    // example a bundler cache) must never reach the stage installation.
    await fs.cp(path.resolve("node_modules"), path.join(root, "node_modules"), {
      recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false,
      filter: async file => {
        if (path.basename(file) === ".cache") return false;
        if ((await fs.lstat(file)).isSymbolicLink()) {
          const link = await fs.readlink(file);
          const modules = path.resolve("node_modules") + path.sep;
          if (path.isAbsolute(link) || !path.resolve(path.dirname(file), link).startsWith(modules)
            || !(await fs.realpath(file)).startsWith(modules)) throw new Error("dependency escapes the export");
        }
        return true;
      },
    });
    const out = path.join(root, ".artifacts");
    await fs.mkdir(out, { recursive: true });
    const options: NodeJS.ProcessEnv = { NODE_ENV: gate ? "test" : "production", LLV_RENDER_BUILD: build, LLV_EVIDENCE_DIR: out,
      LLV_DRAG_VIDEO: out, LLV_VOICE_COMPANION_HANDOFF: out, AGENT_WINDOW_PNG_DIR: out };
    if (gate) options[gate] = "1";
    else {
      options.BOARD_CAPTURE_COMMIT = revision;
      options.BOARD_CAPTURE_CASE = filter;
      await run(process.execPath, ["--bun", "node_modules/.bin/next", "build", "--webpack"], root);
    }
    await run(process.execPath, [...(gate ? ["test", "--test-name-pattern", filter] : []), entry], root, options);
    if (!observations.length) throw new Error("driver returned no material");
    await fs.mkdir(destination, { mode: 0o700 });
    const results: Output[] = [];
    let total = 0;
    for (const row of observations) {
      if (await fs.realpath(row.file).catch(() => "") !== row.file) continue;
      const logical = path.basename(row.file);
      if (!/^[\p{L}\p{N}._-]+$/u.test(logical) || Buffer.byteLength(logical) > 180)
        throw new Error("unsupported material filename");
      const source = await fs.open(row.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await source.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 64 * 1024 * 1024
          || pictureStamp(stat) !== row.stamp || !await openedAt(source, row.file)) continue;
        total += stat.size;
        if (total > 1024 * 1024 * 1024) throw new Error("material export exceeds 1 GiB");
        const file = path.join(destination, row.digest + "-" + results.length + "-" + logical);
        const target = await fs.open(file, "wx", 0o600);
        try {
          const digest = createHash("sha256");
          const block = Buffer.alloc(256 * 1024);
          for (let at = 0; at < stat.size;) {
            const { bytesRead } = await source.read(block, 0, Math.min(block.length, stat.size - at), at);
            if (!bytesRead) throw new Error("incomplete driver output");
            const bytes = block.subarray(0, bytesRead);
            digest.update(bytes);
            for (let offset = 0; offset < bytesRead;) {
              const { bytesWritten } = await target.write(bytes, offset, bytesRead - offset, at + offset);
              if (!bytesWritten) throw new Error("incomplete export");
              offset += bytesWritten;
            }
            at += bytesRead;
          }
          await target.sync();
          if (digest.digest("hex") !== row.digest || pictureStamp(await source.stat()) !== row.stamp
            || !await openedAt(target, file)) throw new Error("driver output changed");
          results.push({ ...row, file, stamp: pictureStamp(await target.stat()) });
        } finally { await target.close(); }
      } finally { await source.close(); }
    }
    if (!results.length) throw new Error("rendered files expired before intake");
    return results;
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
