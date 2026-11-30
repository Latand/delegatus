import fs from "node:fs";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { Database } from "bun:sqlite";

const { filename, indexSql } = workerData as { filename: string; indexSql: string };

function syncPath(filename: string): void {
  const fd = fs.openSync(filename, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

try {
  const db = new Database(filename, { create: false, strict: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const index = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='index' AND name='deployment_list_started'").get();
    if (index?.sql !== indexSql) {
      const directory = dirname(filename);
      if (index || db.query("SELECT 1 FROM entities WHERE kind='deployment' LIMIT 1").get()) {
        const backup = `${filename}.before-deployment-list-millis.sqlite`;
        const staging = `${backup}.partial`;
        const partial = join(staging, "journal.sqlite");
        fs.rmSync(staging, { recursive: true, force: true });
        fs.mkdirSync(staging, { mode: 0o700 });
        try {
          const source = new Database(filename, { readonly: true });
          try { source.exec("PRAGMA busy_timeout = 5000"); source.query("VACUUM INTO ?").run(partial); }
          finally { source.close(); }
          const copied = new Database(partial, { readwrite: true });
          try {
            copied.exec("PRAGMA journal_mode = DELETE");
            if (index) copied.exec("REINDEX deployment_list_started");
            const result = copied.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
            if (result.length !== 1 || result[0]?.integrity_check !== "ok") throw new Error(`deployment list migration backup failed integrity check: ${result[0]?.integrity_check ?? "no result"}`);
          } finally { copied.close(); }
          fs.chmodSync(partial, 0o600); syncPath(partial); fs.renameSync(partial, backup); syncPath(directory);
        } finally { fs.rmSync(staging, { recursive: true, force: true }); }
      }
      db.transaction(() => {
        db.exec("DROP INDEX IF EXISTS deployment_list_started");
        db.exec(indexSql);
      }).immediate();
    }
  } finally { db.close(); }
  parentPort?.postMessage({ ok: true });
} catch (error) {
  parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) });
}
