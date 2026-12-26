import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { captureProcessIdentity, processIdentityMayRun, processIdentityStatus } from "@/lib/processIdentity";
import { smokeJournalVacuum } from "../../scripts/npm-package-smoke.mjs";
import { RuntimeJournal } from "./journal";
import {
  inspectRuntimeJournalFreelist,
  runtimeJournalVacuumDue,
  spawnRuntimeJournalVacuum,
} from "./journalVacuum";

test("the vacuum policy admits the incident freelist and rejects small or recent churn", () => {
  const incident = {
    pageSize: 4_096,
    pageCount: 484_031,
    freelistPages: 438_132,
    autoVacuum: 0,
    lastVacuumAt: null,
  };
  const now = Date.parse("2026-08-31T12:00:00.000Z");

  expect(runtimeJournalVacuumDue(incident, now)).toBe(true);
  expect(runtimeJournalVacuumDue({ ...incident, freelistPages: 100 }, now)).toBe(false);
  expect(runtimeJournalVacuumDue({ ...incident, lastVacuumAt: now - 1_000 }, now)).toBe(false);
});

test("the maintenance child reclaims compacted event pages without changing the retained tail", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-journal-vacuum-"));
  const filename = path.join(directory, "events.sqlite");
  const journal = new RuntimeJournal(filename, { maxEvents: 1_000 });
  for (let index = 0; index < 512; index += 1) {
    journal.append({
      scope: { type: "session", id: "conversation_retained" },
      kind: "delta",
      payload: {
        conversationId: "conversation_retained",
        turnId: "turn-retained",
        text: `${index}:${"x".repeat(8 * 1_024)}`,
      },
    });
  }
  journal.compact(12);

  const before = inspectRuntimeJournalFreelist(filename);
  const beforeBytes = fs.statSync(filename).size;
  expect(before.freelistPages).toBeGreaterThan(0);

  const hostEntry = path.join(import.meta.dir, "main.ts");
  await spawnRuntimeJournalVacuum(filename, hostEntry);
  const after = inspectRuntimeJournalFreelist(filename);
  const database = new Database(filename);
  try {
    expect(database.query("SELECT COUNT(*) AS count FROM events").get()).toEqual({ count: 12 });
    database.exec(`
      CREATE TRIGGER reject_vacuum_stamp BEFORE INSERT ON journal_meta
      WHEN NEW.key = 'last_vacuum_at'
      BEGIN SELECT RAISE(ABORT, 'vacuum stamp refused'); END;
    `);
  } finally {
    database.close();
  }

  expect(journal.replay(journal.snapshot().retentionFloorSeq).events).toHaveLength(12);
  expect(after.freelistPages).toBeLessThan(before.freelistPages);
  expect(fs.statSync(filename).size).toBeLessThan(beforeBytes);
  expect(after.autoVacuum).toBe(2);

  await expect(spawnRuntimeJournalVacuum(filename, hostEntry))
    .rejects.toThrow(/runtime journal vacuum exited with status 1: .*vacuum stamp refused/);
  expect(journal.replay(journal.snapshot().retentionFloorSeq).events).toHaveLength(12);

  journal.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

function buildHostBundle(directory: string) {
  const bundle = path.join(directory, "dist", "runtime-host.mjs");
  const build = Bun.spawnSync([
    process.execPath, "build", "src/runtime-host/main.ts",
    "--target=bun", "--format=esm", `--outfile=${bundle}`,
  ], { cwd: path.resolve(import.meta.dir, "../.."), timeout: 15_000 });
  if (!build.success) throw new Error(build.stderr.toString());
  return bundle;
}

test("the packaged runtime host vacuums its journal from the bundle", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-bundled-vacuum-"));
  try {
    const bundle = buildHostBundle(directory);
    const filename = path.join(directory, "events.sqlite");
    new RuntimeJournal(filename).close();
    const database = new Database(filename);
    try {
      database.exec(`
        CREATE TABLE discarded (payload BLOB);
        INSERT INTO discarded VALUES (zeroblob(70 * 1024 * 1024));
        DROP TABLE discarded;
      `);
    } finally {
      database.close();
    }
    const before = inspectRuntimeJournalFreelist(filename);
    const beforeBytes = fs.statSync(filename).size;
    expect(runtimeJournalVacuumDue(before)).toBe(true);

    // Let the real maintenance timer fire without waiting a minute.
    const preload = path.join(directory, "advance-maintenance.mjs");
    fs.writeFileSync(preload, `
      const interval = globalThis.setInterval;
      globalThis.setInterval = (callback, ms, ...args) =>
        interval(callback, ms === 60_000 ? 10 : ms, ...args);
    `);
    const isolatedEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      TMPDIR: directory,
      LLV_VIEWER_PORT: "0",
      LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
    };
    const child = Bun.spawn([process.execPath, "run", "--preload", preload, bundle], {
      cwd: directory,
      env: {
        ...isolatedEnv,
        LLV_STATE_DIR: directory,
        LLV_RUNTIME_JOURNAL: filename,
        LLV_RUNTIME_HOST_SOCKET: process.platform === "win32"
          ? `\\\\.\\pipe\\${path.basename(directory)}`
          : "./host.sock",
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    let stderr = "";
    const decoder = new TextDecoder();
    const reader = child.stderr.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        stderr += decoder.decode(value, { stream: true });
        if (/^\[runtime journal\] vacuum (?:reclaimed|failed).*\n/m.test(stderr)) {
          child.kill();
        }
      }
    } finally {
      reader.releaseLock();
      if (child.exitCode === null) child.kill();
      await child.exited;
    }

    expect(stderr).toContain("[runtime journal] vacuum reclaimed");
    expect(inspectRuntimeJournalFreelist(filename).freelistPages).toBeLessThan(before.freelistPages);
    expect(fs.statSync(filename).size).toBeLessThan(beforeBytes);

    const importProbe = path.join(directory, "vacuum-import-probe.mjs");
    fs.writeFileSync(importProbe, `
      const ws = require.resolve("ws");
      const report = () => console.log("ws loaded:", Object.hasOwn(require.cache, ws));
      report();
      process.on("exit", report);
    `);
    const workerState = path.join(directory, "worker-state");
    fs.mkdirSync(workerState);
    const worker = Bun.spawnSync([
      process.execPath, "run", "--preload", importProbe, bundle, "--journal-vacuum", filename,
    ], { cwd: directory, env: { ...isolatedEnv, LLV_STATE_DIR: workerState }, timeout: 5_000 });
    if (!worker.success) throw new Error(worker.stderr.toString());
    expect(worker.stdout.toString().trim().split(/\r?\n/)).toEqual(["ws loaded: false", "ws loaded: false"]);
    expect(fs.readdirSync(workerState)).toEqual([]);

    const smoke = () => smokeJournalVacuum(process.execPath, directory, isolatedEnv);
    const { before: packedBytes, after: compactedBytes } = await smoke();
    expect(compactedBytes).toBeLessThan(packedBytes);
    fs.writeFileSync(bundle, "process.exit(0);");
    await expect(smoke()).rejects.toThrow("packaged journal vacuum did not reclaim space");
    fs.unlinkSync(bundle);
    await expect(smoke()).rejects.toThrow();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 35_000);

async function waitUntil(check: () => boolean) {
  const end = performance.now() + 5_000;
  while (!check() && performance.now() < end) await Bun.sleep(10);
  expect(check()).toBe(true);
}

for (const mode of ["setpriv", "ipc"]) {
  test.skipIf(mode === "setpriv" && !fs.existsSync("/usr/bin/setpriv"))(
    `the bundled ${mode} vacuum exits with its parent while SQLite is blocked`, async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-vacuum-parent-"));
      const filename = path.join(directory, "events.sqlite");
      const pidFile = path.join(directory, "child.pid");
      const database = new Database(filename);
      try {
        const bundle = buildHostBundle(directory);
        const command = [process.execPath, "run", bundle, "--journal-vacuum", filename];
        database.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA wal_autocheckpoint = 0;
          CREATE TABLE journal_meta (key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE events (seq INTEGER PRIMARY KEY, payload BLOB);
          INSERT INTO events VALUES (1, zeroblob(1024 * 1024)), (2, 'retained');
          DELETE FROM events WHERE seq = 1;
          PRAGMA wal_checkpoint(TRUNCATE);
        `);
        const initial = fs.statSync(filename).size;

        // A reparented setpriv child or a lost IPC channel must fail closed
        // before opening even an unlocked journal.
        const orphan = Bun.spawnSync([...command, mode === "ipc" ? "ipc" : "0"], {
          cwd: directory, timeout: 5_000,
        });
        expect(orphan.exitCode).toBe(1);
        expect(orphan.stderr.toString()).toContain("journal vacuum host");
        expect(fs.statSync(filename).size).toBe(initial);
        expect(inspectRuntimeJournalFreelist(filename).lastVacuumAt).toBeNull();

        // Leave committed frames in the WAL. Only the child's passive
        // checkpoint can grow the main file while we hold the writer lock.
        database.exec(`
          INSERT INTO events VALUES (3, zeroblob(2 * 1024 * 1024));
          DELETE FROM events WHERE seq = 3;
          BEGIN IMMEDIATE;
        `);
        expect(fs.statSync(filename).size).toBe(initial);
        const { pageSize, pageCount } = inspectRuntimeJournalFreelist(filename);
        const checkpointBytes = pageSize * pageCount;
        expect(checkpointBytes).toBeGreaterThan(initial);
        const launch = () => Bun.spawn([process.execPath, "-e", `
          import fs from "node:fs";
          import { spawnRuntimeJournalVacuum } from "./journalVacuum.ts";
          const exists = fs.existsSync;
          if (process.argv[1] === "ipc") fs.existsSync = p => p !== "/usr/bin/setpriv" && exists(p);
          const spawn = Bun.spawn;
          Bun.spawn = (...args) => {
            const child = spawn(...args);
            fs.writeFileSync(process.argv[4], String(child.pid));
            return child;
          };
          await spawnRuntimeJournalVacuum(process.argv[2], process.argv[3]);
        `, mode, filename, bundle, pidFile], {
          cwd: import.meta.dir, stderr: "inherit", timeout: 15_000, killSignal: "SIGKILL",
        });
        const parent = launch();
        try {
          await waitUntil(() => fs.existsSync(pidFile) && fs.statSync(filename).size === checkpointBytes);
          const worker = captureProcessIdentity(Number(fs.readFileSync(pidFile, "utf8")));
          expect(processIdentityStatus(worker)).toBe("alive");
          expect(parent.exitCode).toBeNull();
          parent.kill("SIGKILL");
          await parent.exited;
          await waitUntil(() => !processIdentityMayRun(worker));
        } finally {
          if (parent.exitCode === null && !parent.signalCode) parent.kill("SIGKILL");
          await parent.exited;
          database.exec("ROLLBACK");
        }
        expect(inspectRuntimeJournalFreelist(filename).lastVacuumAt).toBeNull();
        expect(fs.statSync(filename).size).toBe(checkpointBytes);
        expect(database.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        database.exec("INSERT INTO events VALUES (4, 'new')");
        expect(database.query("SELECT seq, payload FROM events ORDER BY seq").all()).toEqual([
          { seq: 2, payload: "retained" }, { seq: 4, payload: "new" },
        ]);
        expect(await launch().exited).toBe(0);
        expect(inspectRuntimeJournalFreelist(filename).lastVacuumAt).not.toBeNull();
        expect(fs.statSync(filename).size).toBeLessThan(checkpointBytes);
      } finally {
        database.close();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }, 35_000,
  );
}
