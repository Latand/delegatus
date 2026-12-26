import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stateLockWaitsInFlight } from "@/lib/state/lockWait";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";
import type { ConversationCatalogEntry } from "./conversationCatalog";
import { ConversationSearchProjection, conversationSearchMatchSql } from "./conversationSearchProjection";

const roots: string[] = [];
const stores: ConversationSearchProjection[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture(limits?: { entries: number; bytes: number }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-projection-"));
  roots.push(root);
  const filename = path.join(root, "text.sqlite");
  const store = new ConversationSearchProjection(filename, limits);
  stores.push(store);
  return { root, filename, store };
}
function row(n: number): ConversationCatalogEntry {
  return { path: `/catalog/${n}.jsonl`, root: "codex-sessions", name: `${n}`, project: "selected", title: "Catalog", firstPrompt: "", engine: "codex", kind: "session", fmt: "codex", size: 100, mtime: 1 };
}
const text = async (entry: ConversationCatalogEntry) => ({ title: `Title ${entry.name}`, firstPrompt: "Бурштин orchard" });

test("a large warm catalog and a new snapshot decode no transcript text; only changed identities hydrate", async () => {
  const { store } = fixture();
  const catalog = Array.from({ length: 2051 }, (_, n) => row(n));
  let reads = 0;
  const readText = async (entry: ConversationCatalogEntry) => { reads++; return text(entry); };
  expect(await store.search(catalog, "БУРШТИН orchard", { readText })).toHaveLength(catalog.length);
  reads = 0;
  expect(await store.search(catalog.map(entry => ({ ...entry })), "БУРШТИН orchard", { readText })).toHaveLength(catalog.length);
  expect(reads).toBe(0);
  for (const change of [{ size: 101 }, { mtime: 2 }, { engine: "claude" as const }, { title: "new source" }, { kind: "subagent" }]) {
    await store.search([{ ...catalog[0], ...change }], "orchard", { readText });
  }
  expect(reads).toBe(5);
});

test("title overrides, project moves, scope changes and removed rows use current metadata", async () => {
  const { store } = fixture();
  const catalog = [row(1), row(2)];
  let reads = 0;
  const readText = async (entry: ConversationCatalogEntry) => { reads++; return text(entry); };
  await store.search(catalog, "orchard", { readText });
  expect(await store.search([catalog[0]], "renamed", { readText, projectTitle: entry => { entry.title = "Renamed"; } })).toEqual([{ ...catalog[0], title: "Renamed" }]);
  expect(await store.search([catalog[0]], "renamed", { readText })).toEqual([]);
  expect(await store.search([{ ...catalog[0], project: "moved" }], "moved", { readText })).toHaveLength(1);
  expect(await store.search([], "orchard", { readText })).toEqual([]);
  expect(reads).toBe(2);
});

test("byte and entry eviction preserve complete results above either ceiling", async () => {
  for (const limits of [{ entries: 2, bytes: 1_000_000 }, { entries: 100, bytes: 1000 }]) {
    const { store, filename } = fixture(limits);
    const catalog = Array.from({ length: 55 }, (_, n) => row(n));
    for (let round = 0; round < 2; round++) expect(await store.search(catalog, "orchard", { readText: text })).toHaveLength(55);
    const db = new Database(filename, { readonly: true });
    try {
      const totals = db.query<{ rows: number; bytes: number }, []>("SELECT rows,bytes FROM meta").get()!;
      expect(totals.rows).toBeLessThanOrEqual(limits.entries);
      expect(totals.rows).toBeGreaterThan(0);
      expect(totals.bytes).toBeLessThanOrEqual(limits.bytes);
      expect(db.query("SELECT count(*) AS rows,sum(bytes) AS bytes FROM texts").get()).toEqual({ rows: totals.rows, bytes: totals.rows ? totals.bytes : null });
      const plans = [
        db.query(`EXPLAIN QUERY PLAN ${conversationSearchMatchSql(1)}`).all('["orchard"]', row(0).path),
        db.query(`EXPLAIN QUERY PLAN ${conversationSearchMatchSql(3)}`).all('["orchard"]', row(0).path, row(0).path, row(1).path),
        db.query("EXPLAIN QUERY PLAN SELECT seq,path FROM texts WHERE (seq,path)>(?,?) ORDER BY seq,path LIMIT 500").all(-1, ""),
      ];
      expect(JSON.stringify(plans[0])).toContain("sqlite_autoindex_texts_1");
      expect(JSON.stringify(plans[1])).toContain("sqlite_autoindex_texts_1");
      expect(JSON.stringify(plans[2])).toContain("SEARCH texts USING COVERING INDEX text_eviction");
    } finally { db.close(); }
  }
});

test("repeated searches retain future cached rows while misses are hydrated", async () => {
  for (const limits of [{ entries: 24, bytes: 1_000_000 }, { entries: 100, bytes: 10_000 }]) {
    const { store, filename } = fixture(limits);
    const catalog = Array.from({ length: 55 }, (_, n) => row(n));
    let reads = 0;
    const readText = async (entry: ConversationCatalogEntry) => { reads++; return text(entry); };
    expect(await store.search(catalog, "orchard", { readText })).toHaveLength(55);
    expect(reads).toBe(55);
    const db = new Database(filename, { readonly: true });
    let retained = 0;
    try { retained = db.query<{ rows: number; bytes: number }, []>("SELECT rows,bytes FROM meta").get()!.rows; }
    finally { db.close(); }
    expect(retained).toBeGreaterThan(0);
    expect(retained).toBeLessThanOrEqual(limits.entries);
    reads = 0;
    expect(await store.search(catalog, "orchard", { readText })).toHaveLength(55);
    expect(reads).toBe(55 - retained);
    const after = new Database(filename, { readonly: true });
    try {
      const totals = after.query<{ rows: number; bytes: number }, []>("SELECT rows,bytes FROM meta").get()!;
      expect(totals.rows).toBeLessThanOrEqual(limits.entries);
      expect(totals.bytes).toBeLessThanOrEqual(limits.bytes);
    } finally { after.close(); }
  }
});

/** Commits another connection sees, and what is cached. */
function watch(filename: string) {
  const db = new Database(filename, { readonly: true });
  return {
    commits: () => db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version,
    names: () => db.query<{ path: string }, []>("SELECT path FROM texts ORDER BY mtime DESC").all().map(row => path.basename(row.path, ".jsonl")),
    totals: () => db.query<{ rows: number; bytes: number }, []>("SELECT rows,bytes FROM meta").get()!,
    close: () => db.close(),
  };
}

test("a repeated pass over a catalog that fits reads and writes nothing", async () => {
  const { store, filename } = fixture();
  const catalog = Array.from({ length: 100 }, (_, n) => ({ ...row(n), mtime: n + 1 }));
  let reads = 0;
  const readText = async (entry: ConversationCatalogEntry) => { reads++; return text(entry); };
  await store.prepare(catalog, { readText });
  expect(reads).toBe(100);
  const cache = watch(filename);
  try {
    const before = cache.commits();
    await store.prepare(catalog.map(entry => ({ ...entry })), { readText });
    expect(reads).toBe(100);
    expect(cache.commits()).toBe(before);
    // The probe sees a real write.
    await store.prepare([...catalog, { ...row(100), mtime: 101 }], { readText });
    expect(cache.commits()).not.toBe(before);
  } finally { cache.close(); }
});

test("a catalog above either limit keeps its newest conversations and repeated passes write nothing", async () => {
  for (const limits of [{ entries: 30, bytes: 1_000_000 }, { entries: 1000, bytes: 13_000 }]) {
    const { store, filename } = fixture(limits);
    // Directory order: the oldest conversations come first.
    const catalog = Array.from({ length: 100 }, (_, n) => ({ ...row(n), mtime: n + 1 }));
    // A cache an earlier release or a narrow search filled with old conversations.
    await store.search(catalog.slice(0, 60), "orchard", { readText: text });
    await store.prepare(catalog, { readText: text });
    const cache = watch(filename);
    try {
      const kept = cache.names();
      expect(kept.length).toBeGreaterThan(24);
      expect(kept).toEqual(Array.from({ length: kept.length }, (_, n) => `${99 - n}`));
      const before = cache.commits();
      let reads = 0;
      const readText = async (entry: ConversationCatalogEntry) => { reads++; return text(entry); };
      for (let round = 0; round < 2; round++) await store.prepare(catalog, { readText });
      expect(await store.search(catalog, "БУРШТИН orchard", { readText })).toHaveLength(100);
      expect(await store.search(catalog, "title 3", { readText })).toHaveLength(19);
      expect(await store.search(catalog, "missing", { readText })).toEqual([]);
      expect(reads).toBe(5 * (100 - kept.length));
      expect(cache.commits()).toBe(before);
      expect(cache.totals().rows).toBeLessThanOrEqual(limits.entries);
      expect(cache.totals().bytes).toBeLessThanOrEqual(limits.bytes);
    } finally { cache.close(); }
  }
});

test("new, changed and removed conversations reach a full cache at the cost of the oldest only", async () => {
  const { store, filename } = fixture({ entries: 30, bytes: 1_000_000 });
  const catalog = Array.from({ length: 100 }, (_, n) => ({ ...row(n), mtime: n + 1 }));
  await store.prepare(catalog, { readText: text });
  const cache = watch(filename);
  try {
    expect(cache.names().at(-1)).toBe("70");
    const added = [...catalog, { ...row(100), mtime: 101 }];
    await store.prepare(added, { readText: text });
    expect(cache.names()).toEqual(Array.from({ length: 30 }, (_, n) => `${100 - n}`));
    // An old conversation that is written again becomes the newest one.
    const changed = added.map(entry => entry.name === "5" ? { ...entry, mtime: 200, size: 101 } : entry);
    const rewritten = async (entry: ConversationCatalogEntry) => entry.name === "5" ? { title: "Rewritten", firstPrompt: "kestrel" } : text(entry);
    await store.prepare(changed, { readText: rewritten });
    expect(cache.names()).toEqual(["5", ...Array.from({ length: 29 }, (_, n) => `${100 - n}`)]);
    expect((await store.search(changed, "kestrel", { readText: rewritten })).map(entry => entry.title)).toEqual(["Rewritten"]);
    // Two removed conversations make room before any that is still listed.
    const removed = changed.filter(entry => entry.name !== "99" && entry.name !== "90");
    await store.prepare(removed, { readText: rewritten });
    expect(cache.names()).toEqual(["5", "100", ...Array.from({ length: 30 }, (_, n) => `${98 - n}`).filter(name => name !== "90").slice(0, 28)]);
    expect(await store.search(removed, "orchard", { readText: rewritten })).toHaveLength(98);
    expect(cache.totals().rows).toBe(30);
    const settled = cache.commits();
    await store.prepare(removed, { readText: rewritten });
    expect(cache.commits()).toBe(settled);
  } finally { cache.close(); }
});

test("a new arrival can displace an older row in its own batch exactly once", async () => {
  for (const changeVictim of [false, true]) {
    const { store, filename } = fixture({ entries: 30, bytes: 100_000 });
    const catalog = Array.from({ length: 36 }, (_, n) => ({ ...row(n), mtime: 100 - n }));
    await store.prepare(catalog, { readText: text });
    const arrival = { ...row(99), mtime: 75.5 };
    const next = catalog.toSpliced(25, 0, arrival);
    // A changed victim is also a hydration candidate. Its old bytes and
    // slot have already been spent on the arrival.
    if (changeVictim) next[30] = { ...next[30], size: 101 };
    const cache = watch(filename);
    try {
      await store.prepare(next, { readText: text });
      expect(cache.names()).toEqual(next.slice(0, 30).map(entry => entry.name));
      const before = cache.commits();
      expect(await store.search([arrival], "orchard", { readText: async () => { throw new Error("arrival was missed"); } })).toHaveLength(1);
      await store.prepare(next, { readText: text });
      expect(cache.commits()).toBe(before);
      expect(cache.totals().rows).toBe(30);
    } finally { cache.close(); }
  }
});

test("registry overlays share the byte budget and still match the cached prompt when refused", async () => {
  const { store, filename } = fixture({ entries: 100, bytes: 850 });
  const catalog = [row(1), row(2)];
  await store.prepare(catalog, { readText: text });
  const cache = watch(filename);
  const title = "Renamed " + "a".repeat(110);
  const moved = catalog.map(entry => ({ ...entry, project: "Moved" + "й".repeat(70) }));
  const readText = async () => { throw new Error("registry change reopened a transcript"); };
  const renamed = { readText, projectTitle: (entry: { title: string }) => { entry.title = title; } };
  try {
    const before = cache.commits();
    const initial = cache.totals();
    expect(initial.rows).toBe(2);
    expect(initial.bytes).toBeLessThanOrEqual(850);
    for (let round = 0; round < 2; round++) {
      const result = await store.searchWithin(catalog, "renamed orchard", 6000, renamed);
      expect(result).toEqual({ examined: 2, matches: catalog.map(entry => ({ ...entry, title })) });
      expect(cache.totals()).toEqual(initial);
      expect(await store.search(catalog, "title", renamed)).toEqual([]);
      expect(cache.totals()).toEqual(initial);
      expect(await store.search(moved, "moved orchard", { readText })).toHaveLength(2);
      expect(cache.totals()).toEqual(initial);
      expect(await store.search(moved, "selected", renamed)).toEqual([]);
      expect(cache.totals()).toEqual(initial);
      await store.prepare(catalog, { readText });
      expect(cache.totals()).toEqual(initial);
      expect(cache.commits()).toBe(before);
    }
    // A smaller change fits once. Reject the second change in the same batch.
    const options = { readText, projectTitle: (entry: { title: string }) => { entry.title = "short" + "x".repeat(40); } };
    expect(await store.search(catalog, "short", options)).toHaveLength(2);
    expect(cache.totals().bytes).toBe(initial.bytes + 2 * (45 - "Title 1".length));
    expect(cache.totals().bytes).toBeLessThanOrEqual(850);
    const settled = cache.commits();
    expect(await store.search(catalog, "short", options)).toHaveLength(2);
    expect(cache.commits()).toBe(settled);
  } finally { cache.close(); }
});

test("a pass does not put back the title and project that a search applied", async () => {
  const { store, filename } = fixture();
  const catalog = [row(1), row(2)];
  const owned = catalog.map(entry => ({ ...entry, project: "owned" }));
  const projectTitle = (entry: { title: string }) => { entry.title = "Registry title"; };
  await store.prepare(catalog, { readText: text });
  expect(await store.search(owned, "registry owned", { readText: text, projectTitle })).toHaveLength(2);
  const cache = watch(filename);
  try {
    const before = cache.commits();
    await store.prepare(catalog, { readText: text });
    expect(await store.search(owned, "registry owned", { readText: text, projectTitle })).toHaveLength(2);
    expect(cache.commits()).toBe(before);
  } finally { cache.close(); }
  expect(await store.search(catalog, "registry", { readText: text })).toEqual([]);
});

test("foreground search runs between publication batches and returns complete scoped matches", async () => {
  const { store } = fixture();
  const catalog = Array.from({ length: 48 }, (_, n) => row(n));
  let firstBatchEntered!: () => void;
  const firstReady = new Promise<void>(resolve => { firstBatchEntered = resolve; });
  let releaseFirstBatch!: () => void;
  const firstHeld = new Promise<void>(resolve => { releaseFirstBatch = resolve; });
  let secondBatchEntered = false;
  const preparation = store.prepare(catalog, { readText: async entry => {
    if (entry === catalog[0]) { firstBatchEntered(); await firstHeld; }
    if (entry === catalog[24]) secondBatchEntered = true;
    return text(entry);
  } });
  await firstReady;
  // Admit foreground work before publication can enqueue its next batch.
  const foreground = store.search([catalog[47]], "orchard", { readText: text });
  releaseFirstBatch();
  try {
    expect(await foreground).toHaveLength(1);
    expect(secondBatchEntered).toBe(false);
    await preparation;
  } finally {
    releaseFirstBatch();
    await preparation.catch(() => {});
  }
  expect(await store.search(catalog, "orchard", { readText: text })).toHaveLength(48);
});

test("publication queue cancellation and a following scoped search settle without restarting", async () => {
  const { store } = fixture();
  const controller = new AbortController();
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const active = store.search([row(1)], "orchard", { signal: controller.signal, readText: async entry => { entered(); await held; return text(entry); } });
  await ready;
  const queued = store.search([row(2)], "orchard", { readText: text });
  const preparation = store.prepare([row(3)], { readText: text });
  controller.abort();
  release();
  try {
    await expect(active).rejects.toHaveProperty("name", "AbortError");
    expect(await queued).toHaveLength(1);
    await preparation;
    expect(await store.search([row(4)], "orchard", { readText: text })).toHaveLength(1);
  } finally {
    release();
    await Promise.all([active.catch(() => {}), queued.catch(() => {}), preparation.catch(() => {})]);
  }
});

test("an unrelated publication read failure leaves warm scopes available and retryable", async () => {
  const { store } = fixture();
  const selected = row(1);
  const unrelated = { ...row(2), project: "other" };
  await store.search([selected], "orchard", { readText: text });
  await expect(store.prepare([selected, unrelated], { readText: async entry => {
    if (entry.path === unrelated.path) throw new Error("unrelated EACCES");
    return text(entry);
  } })).rejects.toThrow("conversation search projection preparation failed");
  const warm = await store.search([selected], "orchard", { readText: async () => { throw new Error("warm scope reopened its transcript"); } });
  expect(warm).toHaveLength(1);
  expect(warm[0].title).toBe("Title 1");
  await store.prepare([selected, unrelated], { readText: text });
  const retried = await store.search([unrelated], "orchard", { readText: async () => { throw new Error("successful retry was not retained"); } });
  expect(retried).toHaveLength(1);
  expect(retried[0].title).toBe("Title 2");
});

test("failed hydration and cancellation never publish partial text; an identical retry recovers", async () => {
  const { store } = fixture();
  await expect(store.search([row(1)], "orchard", { readText: async () => { throw new Error("read refused"); } })).rejects.toThrow("read refused");
  const controller = new AbortController();
  await expect(store.search([row(1)], "orchard", { signal: controller.signal, readText: async entry => { controller.abort(); return text(entry); } })).rejects.toHaveProperty("name", "AbortError");
  let reads = 0;
  expect(await store.search([row(1)], "orchard", { readText: async entry => { reads++; return text(entry); } })).toHaveLength(1);
  expect(reads).toBe(1);
});

test("queued cancellation answers before the active read finishes and never starts another read", async () => {
  const { store } = fixture();
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const first = store.search([row(1)], "orchard", { readText: async entry => { entered(); await held; return text(entry); } });
  const controller = new AbortController();
  let second: Promise<ConversationCatalogEntry[]> | undefined;
  try {
    await ready;
    second = store.search([row(2)], "orchard", { signal: controller.signal, readText: async () => { throw new Error("cancelled job read a transcript"); } });
    controller.abort();
    await expect(second).rejects.toHaveProperty("name", "AbortError");
  } finally {
    release();
    await first;
    await second?.catch(() => {});
  }
});

test("the queue refuses its 65th request and cancelled queued work never hydrates", async () => {
  const { store } = fixture();
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const controller = new AbortController();
  const first = store.search([row(1)], "orchard", { readText: async entry => { entered(); await held; return text(entry); } });
  const queued: Promise<unknown>[] = [];
  let reads = 0;
  try {
    await ready;
    for (let n = 0; n < 63; n++) queued.push(store.search([row(n + 2)], "orchard", {
      signal: controller.signal, readText: async entry => { reads++; return text(entry); },
    }).catch(error => error));
    await expect(store.search([row(99)], "orchard")).rejects.toThrow("conversation search queue is full");
  } finally {
    controller.abort();
    release();
    await first;
    await Promise.all(queued);
  }
  expect(reads).toBe(0);
});

test("SQLite admission yields while a peer holds the write lock, then resumes", async () => {
  const { store, filename } = fixture();
  await store.search([row(1)], "orchard", { readText: text });
  const peer = new Database(filename);
  peer.exec("BEGIN IMMEDIATE");
  const controller = new AbortController();
  let pending: Promise<ConversationCatalogEntry[]> | undefined;
  try {
    pending = store.search([row(2)], "orchard", { readText: text, signal: controller.signal });
    // The peer holds the lock until the wait is observed. A search that settles
    // first never waited; the test's own timeout bounds a search that hangs.
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    const waiting = () => stateLockWaitsInFlight().some(wait => wait.callSite === "catalog.search.update");
    while (!settled && !waiting()) await new Promise<void>(resolve => setImmediate(resolve));
    expect(waiting()).toBe(true);
    peer.exec("COMMIT");
    expect(await pending).toHaveLength(1);
  } finally {
    controller.abort();
    if (peer.inTransaction) peer.exec("ROLLBACK");
    peer.close();
    await pending?.catch(() => {});
  }
});

test("a peer spending the remaining space during writer admission forces a new budget", async () => {
  const { store, filename } = fixture({ entries: 2, bytes: 850 });
  const catalog = [row(1), row(2)];
  await store.prepare(catalog, { readText: text });
  const peer = new Database(filename);
  peer.exec("BEGIN IMMEDIATE");
  const title = "Renamed " + "x".repeat(37);
  const pending = store.search([catalog[0]], "renamed orchard", { projectTitle: entry => { entry.title = title; } });
  try {
    let settled = false;
    void pending.finally(() => { settled = true; }).catch(() => {});
    const waiting = () => stateLockWaitsInFlight().some(wait => wait.callSite === "catalog.search.update");
    while (!settled && !waiting()) await new Promise<void>(resolve => setImmediate(resolve));
    expect(waiting()).toBe(true);
    peer.query("UPDATE texts SET displayed=?, displayFold=?, bytes=bytes+76 WHERE path=?")
      .run(title, title.toLowerCase(), catalog[1].path);
    peer.exec("COMMIT");
    expect(await pending).toEqual([{ ...catalog[0], title }]);
    expect(peer.query<{ bytes: number }, []>("SELECT bytes FROM meta").get()!.bytes).toBeLessThanOrEqual(850);
    expect(peer.query("SELECT displayed FROM texts WHERE path=?").get(catalog[0].path)).toEqual({ displayed: "Title 1" });
  } finally {
    if (peer.inTransaction) peer.exec("ROLLBACK");
    peer.close();
    await pending.catch(() => {});
  }
});

function restart(root: string, filename: string) {
  return async (mode: string) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "conversationSearchProjection.fixture.ts"), filename, mode], {
      env: { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: root, LLV_STATE_DIR: path.join(root, "state") },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    assertStateChildSuccess(code, stderr);
    return JSON.parse(stdout);
  };
}

test("persisted text survives a real process restart", async () => {
  const { filename, root } = fixture();
  const run = restart(root, filename);
  expect(await run("seed")).toEqual({ reads: 1, matches: 1, retained: 1 });
  expect(await run("reopen")).toEqual({ reads: 0, matches: 1, retained: 1 });
  fs.unlinkSync(filename);
  expect(await run("capped-seed")).toEqual({ reads: 3, matches: 2, retained: 2 });
  expect(await run("capped-reopen")).toEqual({ reads: 0, matches: 2, retained: 2 });
  // What no longer fits is read again after a restart; the file stays as it is.
  const cache = watch(filename);
  try {
    const before = cache.commits();
    expect(await run("capped-prepare")).toEqual({ reads: 1, matches: 2, retained: 2 });
    expect(cache.commits()).toBe(before);
  } finally { cache.close(); }
});

test("page pressure survives process restarts without attempting the same writes", async () => {
  const { filename, root } = fixture();
  const run = restart(root, filename);
  expect(await run("pages-seed")).toEqual({ retained: 24, matches: 24, examined: 24 });
  const db = new Database(filename);
  try {
    expect(db.query<{ page_count: number }, []>("PRAGMA page_count").get()!.page_count).toBeLessThanOrEqual(1024);
    // A failed INSERT would be invisible to data_version after rollback.
    db.exec("CREATE TRIGGER forbid_retry BEFORE INSERT ON texts BEGIN SELECT RAISE(ABORT,'retried full batch'); END");
    const cache = watch(filename);
    try {
      const before = cache.commits();
      for (const mode of ["pages-reopen", "pages-changed"]) {
        expect(await run(mode)).toEqual({ retained: 24, matches: 24, examined: 24 });
        expect(cache.commits()).toBe(before);
      }
    } finally { cache.close(); }
  } finally { db.close(); }
});

test("SQLITE_FULL rolls back a mixed batch, matches it uncached and stops repeat writes", async () => {
  const { store, filename } = fixture();
  const catalog = [row(1), row(2)];
  const added = [catalog[0], { ...catalog[1], size: 101 }, row(3)];
  const readText = async (entry: ConversationCatalogEntry) => ({ title: null, firstPrompt: "orchard ".repeat(4_000) + entry.name });
  await store.prepare(catalog, { readText });
  // Lower the actual SQLite ceiling behind admission's back. Replacing
  // the second row succeeds before the insert exhausts the file.
  const db = (store as unknown as { db: Database }).db;
  db.exec("PRAGMA max_page_count=1");
  const totals = () => db.query("SELECT * FROM meta").get();
  const before = totals();
  const projectTitle = (entry: { title: string }) => { entry.title = "Updated title"; };
  const result = await store.searchWithin(added, "updated orchard", 6000, { readText, projectTitle });
  expect(result).toEqual({ examined: 3, matches: added.map(entry => ({ ...entry, title: "Updated title" })) });
  expect(db.inTransaction).toBe(false);
  expect(totals()).toEqual(before);
  db.exec("CREATE TEMP TRIGGER forbid_retry BEFORE INSERT ON texts BEGIN SELECT RAISE(ABORT,'retried full batch'); END");
  await store.prepare([...catalog, row(3)], { readText });
  expect(await store.search(added, "updated orchard", { readText, projectTitle })).toHaveLength(3);
  expect(totals()).toEqual(before);
  store.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(filename + suffix, { force: true });
  expect(await store.search(added, "orchard", { readText })).toHaveLength(3);
});

test("a peer replacing an untouched row during hydration cannot supply another version's matches", async () => {
  const { store, filename } = fixture();
  const catalog = [row(1), row(2)];
  await store.search(catalog, "orchard", { readText: text });
  const peer = new Database(filename);
  let replaced = false;
  let reads = 0;
  try {
    const matches = await store.search([catalog[0], { ...catalog[1], size: 101 }], "orchard", {
      readText: async entry => {
        reads++;
        if (!replaced) {
          replaced = true;
          peer.query("UPDATE texts SET size=999,promptFold='unrelated text' WHERE path=?").run(catalog[0].path);
        }
        return text(entry);
      },
    });
    expect(matches).toHaveLength(2);
    expect(reads).toBe(3);
  } finally { peer.close(); }
});

test("a failed open is retryable and an unsupported persisted schema is refused without rewriting it", async () => {
  const { store, filename } = fixture();
  fs.mkdirSync(filename);
  await expect(store.search([row(1)], "orchard", { readText: text })).rejects.toThrow();
  fs.rmdirSync(filename);
  expect(await store.search([row(1)], "orchard", { readText: text })).toHaveLength(1);
  store.close();
  const peer = new Database(filename);
  peer.exec("PRAGMA user_version=77");
  peer.close();
  const bytes = fs.readFileSync(filename);
  await expect(store.search([row(1)], "orchard", { readText: text })).rejects.toThrow("unsupported conversation search projection version");
  expect(fs.readFileSync(filename)).toEqual(bytes);
});

test("a budgeted search stops at its budget and resumes from what it left", async () => {
  const { store } = fixture();
  const catalog = Array.from({ length: 100 }, (_, n) => row(n));
  const readText = async (entry: ConversationCatalogEntry) => ({ title: `Title ${entry.name}`, firstPrompt: Number(entry.name) % 30 === 0 ? "orchard" : "" });
  const found: string[] = [];
  const steps: number[] = [];
  for (let at = 0; at < catalog.length;) {
    // A spent budget still pays for one batch, so every step advances.
    const { matches, examined } = await store.searchWithin(catalog.slice(at), "orchard", 0, { readText });
    expect(examined).toBeGreaterThan(0);
    found.push(...matches.map(entry => entry.name));
    steps.push(examined);
    at += examined;
  }
  expect(steps.length).toBeGreaterThan(1);
  expect(steps.reduce((sum, step) => sum + step, 0)).toBe(catalog.length);
  expect(found).toEqual(["0", "30", "60", "90"]);
  expect(await store.searchWithin(catalog, "orchard", 60_000, { readText })).toMatchObject({ examined: 100, matches: [{ name: "0" }, { name: "30" }, { name: "60" }, { name: "90" }] });
  expect(await store.searchWithin([], "orchard", 0, { readText })).toEqual({ matches: [], examined: 0 });
});

test("a budgeted search answers while another search holds the queue, and never runs late", async () => {
  const { store } = fixture();
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const first = store.search([row(1)], "orchard", { readText: async entry => { entered.resolve(); await held.promise; return text(entry); } });
  let reads = 0;
  try {
    await entered.promise;
    expect(await store.searchWithin([row(2)], "orchard", 5, { readText: async entry => { reads++; return text(entry); } }))
      .toEqual({ matches: [], examined: 0 });
  } finally {
    held.resolve();
    await first;
  }
  // The next turn settles after the abandoned one would have run.
  expect(await store.search([row(3)], "orchard", { readText: text })).toHaveLength(1);
  expect(reads).toBe(0);
});

test("a budgeted search keeps its matches when the writer lock stays busy; cancellation and read failures still reject", async () => {
  const { store, filename } = fixture();
  const warm = Array.from({ length: 24 }, (_, n) => row(n));
  await store.search(warm, "orchard", { readText: text });
  const peer = new Database(filename);
  peer.exec("BEGIN IMMEDIATE");
  try {
    // The second batch needs the writer lock the peer never releases.
    const { matches, examined } = await store.searchWithin([...warm, row(99)], "orchard", 60_000, { readText: text });
    expect(examined).toBe(24);
    expect(matches).toHaveLength(24);
    const controller = new AbortController();
    const cancelled = store.searchWithin([row(98)], "orchard", 60_000, { signal: controller.signal, readText: async entry => { controller.abort(); return text(entry); } });
    await expect(cancelled).rejects.toHaveProperty("name", "AbortError");
  } finally {
    peer.exec("ROLLBACK");
    peer.close();
  }
  await expect(store.searchWithin([row(97)], "orchard", 60_000, { readText: async () => { throw new Error("unreadable head"); } })).rejects.toThrow("unreadable head");
});
