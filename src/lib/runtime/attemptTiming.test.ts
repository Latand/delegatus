import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileRuntimeEventStore } from "./eventStore";
import { Database } from "bun:sqlite";
import { flushNativeTiming, readNativeTiming, recordNativeTiming } from "./attemptTiming";
import { splitAttemptTime } from "@/lib/pipelines/accounting";
import type { RuntimeEvent } from "./engineHost";

const at = (ms: number) => new Date(ms).toISOString();
test("real native ledger writer retains observed model and tool intervals without scanning the ledger", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-timing-"));
  const store = new FileRuntimeEventStore(root);
  const events: RuntimeEvent[] = [
    { kind: "turn-started", turnId: "turn", seq: 1, accountingAt: at(10) },
    { kind: "item", turnId: "turn", seq: 2, phase: "started", item: { type: "commandExecution", id: "tool" }, accountingAt: at(20) },
    { kind: "item", turnId: "turn", seq: 3, phase: "completed", item: { type: "commandExecution", id: "tool" }, accountingAt: at(40) },
    { kind: "turn-ended", turnId: "turn", seq: 4, status: "completed", accountingAt: at(80) },
  ];
  for (const event of events) store.append("session", event);
  fs.unlinkSync(path.join(root, "session.jsonl"));
  expect(splitAttemptTime(at(0), at(100), readNativeTiming("session", root))).toMatchObject({ modelMs: 50, toolsMs: 20, unknownMs: 30 });
  expect(readNativeTiming("other", root)).toEqual([]);
});
test.each(["history", "missing-tool-start", "open-tool", "backwards"])("uncertain native time remains unknown: %s", mode => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-unknown-"));
  const store = new FileRuntimeEventStore(root);
  store.append("session", { kind: "turn-started", turnId: "turn", seq: 1, ...(mode === "history" ? {} : { accountingAt: at(10) }) });
  if (mode === "missing-tool-start" || mode === "open-tool") store.append("session", {
    kind: "item", turnId: "turn", seq: 2, accountingAt: at(20), phase: mode === "open-tool" ? "started" : "completed", item: { type: "mcpToolCall", id: "tool" },
  });
  store.append("session", { kind: "turn-ended", turnId: "turn", seq: mode === "missing-tool-start" || mode === "open-tool" ? 3 : 2,
    status: "completed", accountingAt: at(mode === "backwards" ? 0 : 50) });
  expect(readNativeTiming("session", root)).toEqual([]);
});
test("a real process restart preserves completed time and refuses to close a lost owner's turn", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-restart-"));
  new FileRuntimeEventStore(root).append("session", { kind: "turn-started", turnId: "lost", seq: 1, accountingAt: at(10) });
  const child = Bun.spawn([process.execPath, "-e", `
    import { FileRuntimeEventStore } from "./src/lib/runtime/eventStore";
    import { readNativeTiming } from "./src/lib/runtime/attemptTiming";
    const root = process.argv[1]; const store = new FileRuntimeEventStore(root);
    store.append("session", { kind: "turn-ended", turnId: "lost", seq: 2, status: "completed", accountingAt: new Date(50).toISOString() });
    store.append("session", { kind: "turn-started", turnId: "fresh", seq: 3, accountingAt: new Date(60).toISOString() });
    store.append("session", { kind: "turn-ended", turnId: "fresh", seq: 4, status: "completed", accountingAt: new Date(80).toISOString() });
    console.log(JSON.stringify(readNativeTiming("session", root)));
  `, root], { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, errors }).toEqual({ code: 0, errors: "" });
  expect(JSON.parse(output)).toEqual([{ kind: "model", start: 60, end: 80 }]);
  expect(readNativeTiming("session", root)).toEqual(JSON.parse(output));
});


test("replacement of a native ledger cannot reuse a previous generation's time", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-generation-"));
  const first = new FileRuntimeEventStore(root);
  first.append("session", { kind: "turn-started", turnId: "old", seq: 1, accountingAt: at(10) });
  first.append("session", { kind: "turn-ended", turnId: "old", seq: 2, status: "completed", accountingAt: at(50) });
  fs.renameSync(path.join(root, "session.jsonl"), path.join(root, "previous.jsonl"));
  const next = new FileRuntimeEventStore(root);
  next.append("session", { kind: "turn-started", turnId: "new", seq: 1, accountingAt: at(100) });
  next.append("session", { kind: "turn-ended", turnId: "new", seq: 2, status: "completed", accountingAt: at(150) });
  expect(readNativeTiming("session", root)).toEqual([{ kind: "model", start: 100, end: 150 }]);
  expect(splitAttemptTime(at(10), at(50), readNativeTiming("session", root))).toMatchObject({ modelMs: null, unknownMs: 40 });
});

function toolTurn(first: number, tools: number, start = 1_000): RuntimeEvent[] {
  const events: RuntimeEvent[] = [{ kind: "turn-started", turnId: `turn-${first}`, seq: first, accountingAt: at(start) }];
  for (let index = 0; index < tools; index++) for (const phase of ["started", "completed"] as const) events.push({
    kind: "item", turnId: `turn-${first}`, seq: first + events.length, phase,
    item: { type: "commandExecution", id: `tool-${index}` }, accountingAt: at(start + events.length),
  });
  return [...events, { kind: "turn-ended", turnId: `turn-${first}`, seq: first + events.length, status: "completed", accountingAt: at(start + events.length) }];
}

test("agent events only touch memory, and one flush writes the whole turn", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-buffered-"));
  const filename = path.join(root, "timing.sqlite");
  for (const event of toolTurn(2, 200)) recordNativeTiming(root, "session", event, false, "ledger");
  expect(fs.existsSync(filename)).toBe(false);
  flushNativeTiming(root);
  const db = new Database(filename, { readonly: true });
  try {
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.query("SELECT seq, value FROM timing_open").all()).toEqual([{ seq: 403, value: null }]);
    expect(db.query("SELECT count(*) AS turns FROM timing_spans").get()).toEqual({ turns: 1 });
  } finally { db.close(); }
  expect(readNativeTiming("session", root)).toHaveLength(201);
});

test("a killed process loses its unflushed observations and leaves no wrong span", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-killed-"));
  const child = Bun.spawn([process.execPath, "-e", `
    import { flushNativeTiming, recordNativeTiming } from "./src/lib/runtime/attemptTiming";
    const [root] = process.argv.slice(1);
    const at = ms => new Date(ms).toISOString();
    const add = event => recordNativeTiming(root, "session", event, false, "ledger");
    add({ kind: "turn-started", turnId: "kept", seq: 1, accountingAt: at(10) });
    add({ kind: "turn-ended", turnId: "kept", seq: 2, status: "completed", accountingAt: at(20) });
    add({ kind: "turn-started", turnId: "cut", seq: 3, accountingAt: at(30) });
    flushNativeTiming(root);
    add({ kind: "turn-ended", turnId: "cut", seq: 4, status: "completed", accountingAt: at(40) });
    add({ kind: "turn-started", turnId: "lost", seq: 5, accountingAt: at(50) });
    process.kill(process.pid, "SIGKILL");
  `, root], { stdout: "ignore", stderr: "pipe", env: { ...process.env } });
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
  // The successor sees the rest of a turn whose start died with its owner.
  recordNativeTiming(root, "session", { kind: "turn-ended", turnId: "lost", seq: 6, status: "completed", accountingAt: at(60) }, false, "ledger");
  for (const event of toolTurn(7, 0, 70)) recordNativeTiming(root, "session", event, false, "ledger");
  expect(readNativeTiming("session", root)).toEqual([{ kind: "model", start: 70, end: 71 }, { kind: "model", start: 10, end: 20 }]);
});

test("an ordinary exit writes the buffered observations", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-exit-"));
  const child = Bun.spawn([process.execPath, "-e", `
    import { recordNativeTiming } from "./src/lib/runtime/attemptTiming";
    const root = process.argv[1];
    recordNativeTiming(root, "session", { kind: "turn-started", turnId: "last", seq: 1, accountingAt: new Date(10).toISOString() }, false, "ledger");
    recordNativeTiming(root, "session", { kind: "turn-ended", turnId: "last", seq: 2, status: "completed", accountingAt: new Date(20).toISOString() }, false, "ledger");
    process.exit(0);
  `, root], { stdout: "ignore", stderr: "pipe", env: { ...process.env } });
  expect(await child.exited).toBe(0);
  expect(readNativeTiming("session", root)).toEqual([{ kind: "model", start: 10, end: 20 }]);
});

test("a refused flush keeps its observations for the next one", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-busy-"));
  for (const event of toolTurn(1, 1)) recordNativeTiming(root, "session", event, false, "ledger");
  flushNativeTiming(root);
  const other = new Database(path.join(root, "timing.sqlite"));
  try {
    other.exec("BEGIN IMMEDIATE");
    for (const event of toolTurn(5, 1, 2_000)) recordNativeTiming(root, "session", event, false, "ledger");
    flushNativeTiming(root);
    expect(readNativeTiming("session", root)).toHaveLength(2);
    other.exec("ROLLBACK");
    expect(readNativeTiming("session", root)).toHaveLength(4);
  } finally { other.close(); }
});

test("a late flush cannot replace the timing of a newer ledger", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-late-"));
  fs.writeFileSync(path.join(root, "session.jsonl"), "");
  const stat = fs.statSync(path.join(root, "session.jsonl"));
  for (const event of toolTurn(1, 0, 500)) recordNativeTiming(root, "session", event, false, `${stat.dev}:${stat.ino}`);
  flushNativeTiming(root);
  for (const event of toolTurn(1, 0, 100)) recordNativeTiming(root, "session", event, false, "earlier-ledger");
  expect(readNativeTiming("session", root)).toEqual([{ kind: "model", start: 500, end: 501 }]);
});

test("an earlier release reads and writes the file after a rollback", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-rollback-"));
  const child = Bun.spawn([process.execPath, "-e", `
    import { recordNativeTiming } from "./src/lib/runtime/attemptTiming";
    const root = process.argv[1];
    recordNativeTiming(root, "session", { kind: "turn-started", turnId: "new", seq: 1, accountingAt: new Date(10).toISOString() }, false, "ledger");
    recordNativeTiming(root, "session", { kind: "turn-ended", turnId: "new", seq: 2, status: "completed", accountingAt: new Date(20).toISOString() }, false, "ledger");
  `, root], { stdout: "ignore", stderr: "inherit", env: { ...process.env } });
  expect(await child.exited).toBe(0);
  const filename = path.join(root, "timing.sqlite");
  // The statements of the per-event writer and reader that shipped before.
  const read = () => {
    const db = new Database(filename, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout=0");
      return db.query<{ value: string }, [string]>("SELECT value FROM timing_spans WHERE session=? ORDER BY seq DESC LIMIT 256").all("session").map(row => JSON.parse(row.value));
    } finally { db.close(); }
  };
  expect(read()).toEqual([[{ kind: "model", start: 10, end: 20 }]]);
  const db = new Database(filename, { create: true });
  db.exec("CREATE TABLE IF NOT EXISTS timing_open(session TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT); CREATE TABLE IF NOT EXISTS timing_spans(session TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(session,seq))");
  db.query("INSERT OR IGNORE INTO timing_spans VALUES(?,?,?)").run("session", 4, JSON.stringify([{ kind: "model", start: 30, end: 40 }]));
  db.close();
  expect(read()).toHaveLength(2);
  expect(readNativeTiming("session", root)).toHaveLength(2);
});
