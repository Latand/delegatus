import type { Database } from "bun:sqlite";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { statePath } from "@/lib/configDir";
import { assertStateStartupMutation } from "@/lib/stateOwnership";

export function deliveryDatabase(root: string): string {
  return process.env.LLV_RUNTIME_JOURNAL || path.join(root, "runtime-events.sqlite");
}

type Operation = { filename: string; session: string } & (
  | { action: "read"; maxBytes?: number }
  | { action: "revision" }
  | { action: "append"; line: string; expected: number | undefined }
);
type Request = Operation | { filename: string; session: string; action: "import"; source: string };
type Snapshot = { revision: number; contents: string };

// A predecessor Viewer can outlive the host fence and knows nothing about
// SQLite. Deny creation AND reopening before the final scan. chmod cannot
// revoke a descriptor already held, so refuse activation until those close.
function fenceFiles(directory: string, files: typeof fs): string {
  const marker = "Claude delivery moved to SQLite\n";
  const archive = directory + ".preserved";
  const stat = (name: string) => files.lstatSync(name, { throwIfNoEntry: false });
  const original = stat(directory);
  if (original && !original.isDirectory()) {
    if (!original.isFile() || files.readFileSync(directory, "utf8") !== marker) throw new Error("Unsafe Claude delivery fence");
    directory = archive;
  } else {
    // A matching queued id lets the predecessor write stdin after just a
    // read. Make even that lookup fail with ENOTDIR. A racing mkdir fails wx.
    if (original) {
      if (stat(archive)) throw new Error("Preserve the previous Claude delivery archive before upgrading");
      files.renameSync(directory, archive);
    }
    files.writeFileSync(directory, marker, { flag: "wx", mode: 0o600 });
    directory = archive;
  }
  const source = stat(directory);
  if (!source) return directory;
  if (!source.isDirectory()) throw new Error("Unsafe Claude delivery source");
  const names = files.readdirSync(directory).filter(name => name.endsWith(".jsonl"));
  if (!names.length) return directory;
  for (const name of names) {
    const file = directory + "/" + name;
    const info = files.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a private regular Claude ledger");
  }

  const busy = new Error("Claude delivery file still open; drain legacy brokers before activation");
  if (process.platform === "linux") {
    // F_SETLEASE(F_RDLCK) fails while ANY writable descriptor survives,
    // including one in a predecessor container outside our PID namespace.
    // Close immediately: the path fence prevents all subsequent opens.
    const ffi = process.getBuiltinModule("bun:ffi") as typeof import("bun:ffi");
    const libc = ffi.dlopen("libc.so.6", { fcntl: { args: ["i32", "i32", "i32"], returns: "i32" } });
    try {
      for (const name of names) {
        const fd = files.openSync(directory + "/" + name, "r");
        try { if (libc.symbols.fcntl(fd, 1024, 0) !== 0) throw busy; }
        finally { files.closeSync(fd); }
      }
    } finally { libc.close(); }
  } else {
    const spawn = process.getBuiltinModule("child_process").spawnSync;
    if (process.platform === "darwin") {
      const check = spawn("/usr/sbin/lsof", ["-nP", "-t", "+d", directory], { timeout: 10000 });
      if (check.status !== 1 || check.stdout?.length || check.stderr?.length) throw busy;
    } else {
      const check = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; Get-ChildItem -LiteralPath $env:LEDGER -Filter *.jsonl | ForEach-Object { [IO.File]::Open($_.FullName,'Open','Read','None').Dispose() }"],
        { env: { ...process.env, LEDGER: directory }, timeout: 10000 });
      if (check.status !== 0) throw busy;
    }
  }
  return directory;
}

// Self-contained for the bundled host and Viewer (like the journal index migration).
// A null reply means an older journal. Errors, including SQLITE_BUSY, never
// select the legacy reader. Preserve the final newline bit for the native reducer.
function access(request: Request, sqlite: typeof import("bun:sqlite"), files: typeof fs, wait: number, fence: typeof fenceFiles): Snapshot | null {
  const { filename, session, action } = request;
  const importing = action === "import";
  if (!importing) {
    try { files.statSync(filename); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  const writing = importing || action === "append";
  const db: Database = new sqlite.Database(filename, importing ? { create: true } : writing ? { readwrite: true, create: false } : { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=" + wait);
    if (importing) {
      db.exec("PRAGMA synchronous=FULL");
      db.exec(`CREATE TABLE IF NOT EXISTS claude_delivery_records(
        session TEXT NOT NULL, seq INTEGER NOT NULL, line TEXT NOT NULL,
        PRIMARY KEY(session,seq)) WITHOUT ROWID`);
      db.exec(`CREATE TABLE IF NOT EXISTS claude_delivery_sources(
        session TEXT PRIMARY KEY, size INTEGER NOT NULL, stamp TEXT NOT NULL, fragment TEXT NOT NULL) WITHOUT ROWID`);
      const directory = fence(request.source, files);
      let names: string[] = [];
      try { names = files.readdirSync(directory); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const insert = db.query("INSERT INTO claude_delivery_records VALUES(?,?,?)");
      const source = db.query<{ size: number; stamp: string; fragment: string }, [string]>("SELECT size,stamp,fragment FROM claude_delivery_sources WHERE session=?");
      const mark = db.query("INSERT OR REPLACE INTO claude_delivery_sources VALUES(?,?,?,?)");
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const id = decodeURIComponent(name.slice(0, -6));
        if (encodeURIComponent(id) + ".jsonl" !== name) throw new Error("Ambiguous Claude ledger filename");
        const file = directory + "/" + name;
        const stat = files.lstatSync(file, { bigint: true });
        if (!stat.isFile()) throw new Error("Expected a regular Claude ledger");
        const stamp = [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(":");
        const prior = source.get(id);
        if (prior?.stamp === stamp && prior.size === Number(stat.size)) continue;
        const data = files.readFileSync(file, "utf8");
        const after = files.lstatSync(file, { bigint: true });
        if (stamp !== [after.dev, after.ino, after.mtimeNs, after.ctimeNs].join(":") || after.size !== stat.size) {
          throw new Error("Claude delivery file changed during import");
        }
        // An older host may have appended during rollback. Only a matching
        // prefix can be extended. Never replace or silently fork newer proof.
        const existing = db.query<{ line: string }, [string]>("SELECT line FROM claude_delivery_records WHERE session=? ORDER BY seq").all(id);
        const prefix = existing.map(row => row.line).join("");
        const previous = prefix + (prior?.fragment ?? "");
        if (!data.startsWith(previous) && !previous.startsWith(data)) throw new Error("Divergent Claude delivery ledger after rollback");
        db.transaction(() => {
          let seq = existing.length;
          let start = prefix.length;
          while (start < data.length) {
            const newline = data.indexOf("\n", start);
            if (newline < 0) break;
            const end = newline + 1;
            insert.run(id, ++seq, data.slice(start, end));
            start = end;
          }
          // Fragments are never records. Keep their bytes for the old
          // reducer's uncertainty rules and for a faithful rollback export.
          mark.run(id, Number(stat.size), stamp, data.length < previous.length ? prior?.fragment ?? "" : data.slice(start));
        }).immediate();
      }
      db.exec(`CREATE VIEW IF NOT EXISTS claude_delivery_ready AS
        SELECT session,seq,line FROM claude_delivery_records UNION ALL
        SELECT session,9007199254740991,fragment FROM claude_delivery_sources WHERE fragment<>''`);
      return { revision: 0, contents: "" };
    }
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='view' AND name='claude_delivery_ready'").get()) return null;
    if (action === "read") {
      const rows = db.query<{ line: string }, [string]>("SELECT line FROM claude_delivery_ready WHERE session=? ORDER BY seq");
      const lines: string[] = [];
      let remaining = request.maxBytes;
      for (const { line } of rows.iterate(session)) {
        if (remaining !== undefined && (remaining -= Buffer.byteLength(line)) < 0) throw new Error("Claude delivery read exceeds proof bound");
        lines.push(line);
      }
      return { revision: lines.length, contents: lines.join("") };
    }
    const last = () => db.query<{ seq: number; partial: number }, [string, string]>(
      `SELECT coalesce((SELECT max(seq) FROM claude_delivery_records WHERE session=?),0) AS seq,
        EXISTS(SELECT 1 FROM claude_delivery_sources WHERE session=? AND fragment<>'') AS partial`).get(session, session)!;
    if (action === "revision") {
      const tail = last();
      return { revision: tail.seq + tail.partial, contents: "" };
    }
    db.exec("PRAGMA synchronous=FULL");
    return db.transaction(() => {
      const tail = last();
      if (tail.partial) throw new Error("Claude delivery ledger has an unresolved partial record");
      const seq = tail.seq;
      if (request.expected !== seq) throw new Error("Claude delivery ledger changed before append");
      db.query("INSERT INTO claude_delivery_records VALUES(?,?,?)").run(session, seq + 1, request.line);
      return { revision: seq + 1, contents: "" };
    }).immediate();
  } finally { db.close(); }
}

// Synchronous compatibility readers (e.g. transcript attribution) never wait
// on a lock. Delivery and reconciliation use the bounded worker below.
export function deliverySnapshot(request: Operation): Snapshot | null {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("Claude delivery requires Bun SQLite");
  return access(request, sqlite, fs, 0, fenceFiles);
}

/** Offline readers and image collection use one read transaction, with at
 * most one session assembled at a time. Return false only for a file-era store. */
export function scanDeliverySessions(filename: string, visit: (session: string, contents: string) => void): boolean {
  if (!fs.existsSync(filename)) return false;
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("Claude delivery requires Bun SQLite");
  const db = new sqlite.Database(filename, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=0");
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='view' AND name='claude_delivery_ready'").get()) return false;
    let session: string | undefined;
    let lines: string[] = [];
    for (const row of db.query<{ session: string; line: string }, []>(
      "SELECT session,line FROM claude_delivery_ready ORDER BY session,seq").iterate()) {
      if (session !== row.session) {
        if (session !== undefined) visit(session, lines.join(""));
        session = row.session;
        lines = [];
      }
      lines.push(row.line);
    }
    if (session !== undefined) visit(session, lines.join(""));
    return true;
  } finally { db.close(); }
}

const source = `
const { parentPort } = require("node:worker_threads");
const fenceFiles = (${fenceFiles.toString()});
const access = (${access.toString()});
const sqlite = require("bun:sqlite"), fs = require("node:fs");
parentPort.on("message", function run({ id, request, until }, delay = 5) {
  try {
    const wait = Math.ceil(until - performance.timeOrigin - performance.now());
    if (wait <= 0) throw new Error("queue deadline exceeded");
    parentPort.postMessage({ id, result: access(request, sqlite, fs, request.action === "import" ? wait : 0, fenceFiles) });
  } catch (error) {
    // SQLITE_BUSY aborts the transaction. Only retry after rollback and close.
    if (error.code === "SQLITE_BUSY" && performance.timeOrigin + performance.now() + delay < until) {
      if (delay === 5) parentPort.postMessage({ id, busy: request.action });
      setTimeout(() => run({ id, request, until }, Math.min(50, delay * 2)), delay);
    } else parentPort.postMessage({ id, error: request.action + ": " + String(error) });
  }
});`;

interface Pending {
  resolve(value: Snapshot | null): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}
export const deliveryBusy = channel("delegatus.claude-delivery.busy");
let worker: Worker | undefined;
let next = 0;
const pending = new Map<number, Pending>();

export function deliveryIO(request: Operation) {
  return submit(request);
}

/** A refused revision rolled back without storing anything, and it means some
 * other append won. Replay and decide again. Every other failure, a deadline
 * included, can hide a stored append and passes through untouched. */
export async function onCurrentRevision<T>(decide: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await decide(); }
    catch (error) {
      if (attempt === 8 || !String(error).includes("Claude delivery ledger changed before append")) throw error;
    }
  }
}

async function submit(request: Request): Promise<Snapshot | null> {
  if (pending.size >= 512) throw new Error("Claude delivery worker queue full");
  if (!worker) {
    const current = worker = new Worker(source, { eval: true, name: "claude-delivery" });
    const fail = (error: Error) => {
      if (worker !== current) return;
      worker = undefined;
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
      pending.clear();
    };
    current.on("error", fail);
    current.on("exit", () => fail(new Error("Claude delivery worker exited")));
    current.on("message", ({ id, result, error, busy }) => {
      const item = pending.get(id);
      if (!item) return;
      if (busy) { deliveryBusy.publish(busy); return; }
      pending.delete(id);
      clearTimeout(item.timer);
      if (!pending.size) current.unref();
      if (error) item.reject(new Error("Claude delivery " + error));
      else item.resolve(result);
    });
  }
  const current = worker;
  const id = ++next;
  const budget = request.action === "import" ? 120_000 : 1000;
  return new Promise((resolve, reject) => {
    current.ref();
    const timer = setTimeout(() => {
      pending.delete(id);
      if (!pending.size) current.unref();
      reject(new Error("Claude delivery " + request.action + " deadline exceeded"));
    }, budget);
    pending.set(id, { resolve, reject, timer });
    try { current.postMessage({ id, request, until: performance.timeOrigin + performance.now() + budget }); }
    catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      if (!pending.size) current.unref();
      reject(error);
    }
  });
}

export async function importClaudeDeliveries(root: string, filename = deliveryDatabase(root)): Promise<void> {
  assertStateStartupMutation(root, "Claude delivery ledger import");
  assertStateStartupMutation(path.dirname(filename), "Claude delivery journal schema");
  await submit({ filename, session: "", action: "import", source: path.join(root, "claude-delivery-ledger") });
}

export function defaultDeliveryDatabase(directory: string): string | undefined {
  return directory === statePath("claude-delivery-ledger") ? deliveryDatabase(path.dirname(directory)) : undefined;
}
