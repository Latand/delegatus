/** Board reads of a built Viewer on a busy main loop. See docs/perf/board-body-delivery.md.
 *
 *   bun scripts/measure-board-reads.ts [--root <built checkout>] [--out <file>] [--tasks <count>] [--directories <count>]
 *     [--entry <standalone server.js>]   serve that instead of `next start`
 *     [--board settled|changing]         only one of the two cases
 *     [--browser]                        only check that Chromium (CHROME_BIN) decodes the body once
 *     [--seed-only]                      only print the size of the synthetic board
 *
 * It fills a private state directory, serves the build in `--root` with
 * `next start` as package.json does, and reads `/api/files?view=summary` as a
 * team's owner and as a member. This file is also preloaded into that server,
 * where it keeps the main loop busy with turns of 20 to 60 ms and times the
 * large synchronous steps from outside the application, so the same bytes
 * measure a revision that does not have this script.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { isMainThread } from "node:worker_threads";

const LARGE = 1_000_000;
const probeFile = process.env.LLV_BOARD_READ_PROBE;

type Mark = { at: number; name: string; ms: number; id?: string };

/** Runs inside the served Viewer. Writes what it saw every 200 ms. */
function probe(file: string): void {
  const clock = performance.now.bind(performance);
  let marks: Mark[] = [];
  const mark = (name: string, ms: number, id?: string) => { marks.push({ at: Date.now(), name, ms: Math.round(ms * 10) / 10, ...(id ? { id } : {}) }); };
  const timed = <T>(name: string, size: (result: T) => number, work: () => T): T => {
    const started = clock();
    const result = work();
    if (size(result) >= LARGE) mark(name, clock() - started);
    return result;
  };
  const parse = JSON.parse, stringify = JSON.stringify;
  JSON.parse = ((text: string, reviver?: never) => typeof text === "string" && text.length >= LARGE
    ? timed("JSON.parse", () => LARGE, () => parse(text, reviver)) : parse(text, reviver)) as typeof JSON.parse;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => timed("JSON.stringify", (text: string | undefined) => text?.length ?? 0, () => stringify(...args))) as typeof JSON.stringify;
  const encode = TextEncoder.prototype.encode;
  TextEncoder.prototype.encode = function (this: TextEncoder, text?: string) { return timed("TextEncoder.encode", bytes => bytes.length, () => encode.call(this, text)); } as typeof encode;
  const hash = Object.getPrototypeOf(crypto.createHash("sha1")) as { update(data: string | Uint8Array, encoding?: never): unknown };
  const update = hash.update;
  hash.update = function (data, encoding) { return timed("hash", () => data.length, () => update.call(this, data, encoding)); };
  const text = Buffer.prototype.toString;
  Buffer.prototype.toString = function (this: Buffer, ...args: never[]) { return this.length < LARGE ? text.apply(this, args) : timed("Buffer.toString", () => LARGE, () => text.apply(this, args)); } as typeof text;
  const byteLength = Buffer.byteLength;
  Buffer.byteLength = ((value: string, ...rest: never[]) => typeof value === "string" && value.length >= LARGE ? timed("Buffer.byteLength", () => LARGE, () => byteLength(value, ...rest)) : byteLength(value, ...rest)) as typeof byteLength;
  const json = Response.prototype.json;
  Response.prototype.json = function (this: Response) {
    const started = clock();
    const result = json.call(this) as Promise<unknown>;
    const sync = clock() - started;
    if (sync >= 2) mark("Response.json", sync);
    return result;
  } as typeof json;
  /* A board read asks whether a transcript appeared, which stats every directory
     that can hold one. The walk is timed from its first stat to its last. */
  const stat = fs.promises.stat;
  let walk = { at: 0, from: 0, last: 0, pending: 0, stats: 0 };
  fs.promises.stat = (async (target: string, ...rest: never[]) => {
    if (!String(target).startsWith(`${process.env.HOME}/.claude/projects`)) return stat(target, ...rest);
    if (String(target) === `${process.env.HOME}/.claude/projects`) walked(0);
    if (!walk.stats) walk = { at: Date.now(), from: clock(), last: 0, pending: 0, stats: 0 };
    walk.pending++; walk.stats++;
    try { return await stat(target, ...rest); } finally { walk.pending--; walk.last = clock(); }
  }) as typeof stat;
  const walked = (idle = 100) => {
    if (!walk.stats || walk.pending || clock() - walk.last < idle) return;
    marks.push({ at: walk.at, name: "directory walk", ms: Math.round(walk.last - walk.from) });
    walk.stats = 0;
  };
  const id = (response: http.ServerResponse) => String((response.req as http.IncomingMessage | undefined)?.headers["x-measure-id"] ?? "");
  const setHeader = http.ServerResponse.prototype.setHeader;
  http.ServerResponse.prototype.setHeader = function (name, value) {
    if (String(name).toLowerCase() === "etag" && id(this)) mark("route answered", 0, id(this));
    return setHeader.call(this, name, value);
  };
  const emit = http.Server.prototype.emit;
  http.Server.prototype.emit = function (this: http.Server, event: string, ...args: unknown[]) {
    const from = event === "request" ? String((args[0] as http.IncomingMessage).headers["x-measure-id"] ?? "") : "";
    if (from) mark("request received", 0, from);
    return emit.call(this, event, ...args);
  } as typeof emit;

  /* Turns of 20 to 60 ms, the same sequence every run. What runs between two
     of them is the server's own work, so the longest such stretch is its gap. */
  let seed = 7, ended = 0;
  const turn = () => {
    const now = clock();
    if (ended && now - ended >= 5) mark("gap", now - ended);
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const until = clock() + 20 + (seed / 2147483648) * 40;
    while (clock() < until) { /* a busy Viewer */ }
    ended = clock();
    setImmediate(turn);
  };
  const flush = () => {
    walked();
    if (marks.length) { const lines = marks.map(row => stringify(row)).join("\n"); marks = []; fs.appendFileSync(file, `${lines}\n`); }
    setTimeout(flush, 200);
  };
  flush();
  const started = () => fs.existsSync(`${file}.busy`) ? turn() : void setTimeout(started, 100);
  started();
}

type Read = { status: number; firstMs: number; lastMs: number; wireBytes: number; bodyBytes: number; pieces: number; encoding: string | null; etag: string | null; layers: number; id: string; at: number };

/** One GET without a client library's own decoding, so the wire is what is measured. */
function read(port: number, headers: Record<string, string>): Promise<Read> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const started = performance.now(), at = Date.now();
    const request = http.get({ host: "127.0.0.1", port, path: "/api/files?view=summary", agent: false, headers: { "accept-encoding": "gzip", ...headers, "x-measure-id": id } }, response => {
      const chunks: Buffer[] = [];
      let firstMs = 0;
      response.on("data", (chunk: Buffer) => { firstMs ||= performance.now() - started; chunks.push(chunk); });
      response.on("error", reject);
      response.on("end", () => {
        const lastMs = performance.now() - started;
        let body: Buffer = Buffer.concat(chunks), layers = 0;
        const wireBytes = body.length;
        while (body[0] === 0x1f && body[1] === 0x8b) { body = gunzipSync(body); layers++; }
        const files = response.statusCode === 200 ? JSON.parse(body.toString("utf8")) as { tasks?: unknown[] } : null;
        if (files && !files.tasks?.length) return reject(new Error("the board answered without tasks"));
        resolve({ status: response.statusCode!, firstMs, lastMs, wireBytes, bodyBytes: body.length, pieces: chunks.length,
          encoding: response.headers["content-encoding"] ?? null, etag: response.headers.etag ?? null, layers, id, at });
      });
    });
    request.on("error", reject);
  });
}

const round = (value: number) => Math.round(value);
const middle = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return round((sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2); };
const option = (name: string) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };

async function main(): Promise<void> {
  const root = path.resolve(option("--root") ?? process.cwd());
  const tasks = Number(option("--tasks") ?? 3_650);
  const temporary = process.env.TMPDIR;
  if (!temporary || !process.argv.includes("--seed-only") && !fs.existsSync(path.join(root, ".next/BUILD_ID"))) throw new Error("needs a private TMPDIR and a finished build in --root");
  const sandbox = fs.mkdtempSync(path.join(temporary, "board-reads-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "", NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", NEXT_PUBLIC_RUNTIME_UI: "1",
    HOME: sandbox, XDG_CONFIG_HOME: path.join(sandbox, "config"), TMPDIR: sandbox, LLV_STATE_DIR: path.join(sandbox, "state"),
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_ACCOUNT_CONTROLLER_DISABLED: "1", LLV_ACCOUNT_QUOTA_DISABLED: "1", LLV_REAPER_ENABLED: "0",
  };
  Object.assign(process.env, env);
  fs.mkdirSync(env.LLV_STATE_DIR!, { recursive: true });

  const { teamStore } = await import("../src/lib/team/store");
  const { createWorkspace } = await import("../src/lib/team/workspaces");
  const { mintSession, MEMBER_COOKIE } = await import("../src/lib/team/sessions");
  const { saveTasks, mutateTasksAsync } = await import("../src/lib/tasks/store");
  const { isTask } = await import("../src/lib/tasks/store");
  const at = new Date().toISOString();
  const browser = process.argv.includes("--browser");
  const store = teamStore();
  const owner = { id: "owner", role: "owner" as const, name: "Owner", status: "active" as const, color: "teal" as const, telegram: null, createdAt: at, createdBy: "claim", revokedAt: null };
  // Without an owner this is a solo install, which Chromium opens without a session.
  if (!browser) store.insertMember(owner);
  if (!browser) store.insertMember({ ...owner, id: "member", name: "Member", role: "member" });
  const projects = Array.from({ length: 20 }, (_, index) => `repo-${crypto.createHash("sha1").update(`project ${index}`).digest("hex").slice(0, 8)}`);
  const workspace = `w_${"0".repeat(32)}`;
  // The member reads nineteen projects of twenty, close to the whole board.
  if (!browser) createWorkspace(store, owner, { id: workspace, name: "Shared", projects: projects.slice(0, 19) });
  if (!browser) store.putWorkspaceMember(workspace, "member", "member", "owner", at);
  const cookie = (id: string) => (browser ? {} as Record<string, string> : { cookie: `${MEMBER_COOKIE}=${mintSession(store, id, "claim", { surface: "desktop", browser: "chrome" }).value}` });

  // Prose of ordinary words and ids, so gzip finds about what it finds on a real board.
  let state = 11;
  const next = (limit: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor((state / 2147483648) * limit); };
  // Half the words are Cyrillic, as on a Ukrainian board: such a body is a two-byte string.
  const words = Array.from({ length: 420 }, (_, index) => {
    const word = crypto.createHash("sha1").update(`word ${index}`).digest("base64").replace(/[^a-z]/gi, "").toLowerCase().slice(0, 3 + (index % 8));
    return index % 2 ? word : [...word].map(letter => String.fromCharCode(0x430 + letter.charCodeAt(0) - 97)).join("");
  });
  const prose = (length: number) => { let text = ""; while (text.length < length) text += `${words[Math.floor(next(420) * (next(1_000) / 1_000) ** 2)]} `; return text.slice(0, length); };
  const rows = Array.from({ length: tasks }, (_, index) => ({
    id: `${crypto.createHash("sha1").update(`task ${index}`).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5")}`,
    project: projects[index % projects.length]!, status: "inbox" as const, text: `${prose(60)}\n${prose(900)}`,
    note: { text: prose(270).trim(), author: { kind: "operator" as const }, updatedAt: at }, placement: "unplaced" as const, assignments: [], board: "shown" as const, createdAt: at, updatedAt: at,
  }));
  // Sessions without a transcript: nothing on the board, and all of them walked.
  const directories = Number(option("--directories") ?? 4_000);
  for (let index = 0; index < directories / 2; index++) fs.mkdirSync(path.join(sandbox, ".claude/projects", `-project-${index % 20}`, `session-${index}`, "subagents"), { recursive: true });
  if (!rows.every(isTask)) throw new Error("a seeded task is not one the store accepts");
  saveTasks(rows as unknown as Parameters<typeof saveTasks>[0]);
  if (process.argv.includes("--seed-only")) {
    const { GET } = await import("../src/app/api/files/operatorProjection");
    process.env.LLV_FILES_RESPONSE_WORKER_DISABLED = "1";
    const body = await (await GET(new Request("http://127.0.0.1/api/files?view=summary"))).text();
    console.log(JSON.stringify({ tasks: JSON.parse(body).tasks.length, bodyBytes: Buffer.byteLength(body), gzipBytes: gzipSync(body, { level: 6 }).length }));
    fs.rmSync(sandbox, { recursive: true, force: true });
    return;
  }

  const listener = net.createServer();
  const port = await new Promise<number>(resolve => listener.listen(0, "127.0.0.1", () => { const address = listener.address() as net.AddressInfo; listener.close(() => resolve(address.port)); }));
  const file = path.join(sandbox, "probe.jsonl");
  const log = fs.openSync(path.join(sandbox, "server.log"), "w");
  // `--entry` names the standalone server instead of `next start`.
  const entry = option("--entry");
  const server = spawn(process.execPath, ["--preload", import.meta.path, "--bun", ...(entry ? [entry] : ["node_modules/.bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)])],
    { cwd: root, env: { ...env, LLV_STATE_OWNER: "viewer", LLV_BOARD_READ_PROBE: file, PORT: String(port), HOSTNAME: "127.0.0.1" }, stdio: ["ignore", log, log] });
  const exited = new Promise<void>(resolve => server.once("exit", () => resolve()));
  const marksBetween = (from: number, to: number) => fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Mark).filter(row => row.at >= from && row.at <= to);
  try {
    const callers = [
      // A browser on the board protocol, and a member's read, which is always whole JSON.
      ["owner", { ...cookie("owner"), "x-llv-board-protocol": "2" }],
      ["member", cookie("member")],
    ] as const;
    for (const deadline = Date.now() + 90_000; ; await Bun.sleep(300)) {
      if (server.exitCode !== null || Date.now() > deadline) throw new Error(`the server did not answer: ${fs.readFileSync(path.join(sandbox, "server.log"), "utf8").slice(-2_000)}`);
      try { if ((await read(port, callers[1][1])).status === 200) break; } catch { /* booting */ }
    }
    if (browser) {
      const wire = await read(port, {});
      const chrome = spawn(process.env.CHROME_BIN || "google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", `--user-data-dir=${path.join(sandbox, "chrome")}`, "--timeout=30000", "--dump-dom", `http://127.0.0.1:${port}/api/files?view=summary`], { stdio: ["ignore", "pipe", "ignore"] });
      const page: Buffer[] = [];
      chrome.stdout.on("data", (chunk: Buffer) => page.push(chunk));
      await new Promise<void>((resolve, reject) => chrome.once("close", () => resolve()).once("error", reject));
      const shown = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(Buffer.concat(page).toString("utf8"))?.[1] ?? "";
      const board = JSON.parse(shown.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&nbsp;", "\u00a0").replaceAll("&amp;", "&")) as { tasks: unknown[] };
      if (board.tasks.length !== tasks || wire.layers !== 1 || wire.encoding !== "gzip") throw new Error(`the browser read ${board.tasks.length} of ${tasks} tasks; the wire had ${wire.layers} gzip layers named ${wire.encoding}`);
      console.log(JSON.stringify({ browser: true, entry: entry ? "standalone" : "next start", runtime: `bun ${process.versions.bun}`, tasksShown: board.tasks.length, wireBytes: wire.wireBytes, bodyBytes: wire.bodyBytes, gzipLayers: wire.layers, encoding: wire.encoding }));
      return;
    }
    for (let warm = 0; warm < 3; warm++) for (const [, headers] of callers) { await read(port, headers); await Bun.sleep(700); }
    fs.writeFileSync(`${file}.busy`, "");
    await Bun.sleep(1_000);

    const results: Record<string, unknown>[] = [];
    for (const board of ["settled", "changing"] as const) {
      if ((option("--board") ?? board) !== board) continue;
      let writing = board === "changing", writes = 0;
      const writer = (async () => {
        while (writing) {
          await mutateTasksAsync(current => ({ tasks: current.map((task, index) => index === writes % 50 ? { ...task, text: `Revision ${writes}\n${task.text.slice(-900)}`, updatedAt: new Date().toISOString() } : task), result: undefined }));
          writes++;
          await Bun.sleep(1_000);
        }
      })();
      for (const [caller, headers] of callers) {
        await read(port, headers);
        const from = Date.now();
        const reads: Read[] = [];
        for (let index = 0; index < 10; index++) { reads.push(await read(port, headers)); await Bun.sleep(board === "changing" ? 400 : 100); }
        const to = Date.now();
        await Bun.sleep(500);
        const marks = marksBetween(from, to);
        const steps: Record<string, { count: number; worstMs: number }> = {};
        for (const row of marks) if (row.ms && row.name !== "gap") {
          const step = steps[row.name] ??= { count: 0, worstMs: 0 };
          step.count++; step.worstMs = Math.max(step.worstMs, row.ms);
        }
        const phase = (one: Read, name: string) => marks.find(row => row.id === one.id && row.name === name)?.at;
        const phases = reads.flatMap(one => {
          const received = phase(one, "request received"), answered = phase(one, "route answered");
          return received && answered ? [{ accept: received - one.at, route: answered - received, first: one.at + one.firstMs - answered }] : [];
        });
        const gaps = marks.filter(row => row.name === "gap").map(row => row.ms);
        // A gap is recorded when it ends, and a step when it ends inside one.
        const longest = marks.filter(row => row.name === "gap").reduce<Mark | undefined>((worst, row) => !worst || row.ms > worst.ms ? row : worst, undefined);
        const inside = longest ? marks.filter(row => row !== longest && row.ms && row.name !== "directory walk" && row.at <= longest.at && row.at >= longest.at - longest.ms).map(row => `${row.name} ${row.ms}`) : [];
        results.push({ board, caller, reads: reads.length,
          firstMs: { median: middle(reads.map(row => row.firstMs)), worst: round(Math.max(...reads.map(row => row.firstMs))) },
          lastMs: { median: middle(reads.map(row => row.lastMs)), worst: round(Math.max(...reads.map(row => row.lastMs))) },
          transferMs: { median: middle(reads.map(row => row.lastMs - row.firstMs)), worst: round(Math.max(...reads.map(row => row.lastMs - row.firstMs))) },
          longestGapMs: round(Math.max(0, ...gaps)), longestGapSteps: inside,
          gapsOver50Ms: gaps.filter(ms => ms >= 50).length,
          bodies: new Set(reads.map(row => row.etag)).size, status: [...new Set(reads.map(row => row.status))], encoding: [...new Set(reads.map(row => row.encoding))], gzipLayers: [...new Set(reads.map(row => row.layers))],
          bodyBytes: reads.at(-1)!.bodyBytes, wireBytes: reads.at(-1)!.wireBytes,
          ...(phases.length ? { phasesMedianMs: { accept: middle(phases.map(row => row.accept)), route: middle(phases.map(row => row.route)), firstByte: middle(phases.map(row => row.first)) } } : {}),
          steps });
      }
      writing = false;
      await writer;
    }
    const report = { measuredAt: new Date().toISOString(), runtime: `bun ${process.versions.bun}`, root: path.basename(root), entry: entry ? "standalone" : "next start", tasks, directories, rssBytes: Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${server.pid}/status`, "utf8"))?.[1] ?? 0) * 1024, results };
    const target = option("--out");
    if (target) fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report));
  } finally {
    server.kill("SIGTERM");
    const timer = setTimeout(() => server.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(timer);
    fs.closeSync(log);
    if (option("--keep-log")) fs.copyFileSync(path.join(sandbox, "server.log"), option("--keep-log")!);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

if (probeFile) { if (isMainThread) probe(probeFile); }
else { await main(); process.exit(0); }
