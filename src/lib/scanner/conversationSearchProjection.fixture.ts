import { Database } from "bun:sqlite";
import { ConversationSearchProjection } from "./conversationSearchProjection";
import type { ConversationCatalogEntry } from "./conversationCatalog";
const [filename, mode] = process.argv.slice(2);
const capped = mode.startsWith("capped-");
const pages = mode.startsWith("pages-");
const store = new ConversationSearchProjection(filename, pages ? { entries: 100, bytes: 12_000_000, pages: 1024 } : capped ? { entries: 2, bytes: 10_000 } : undefined);
const entry: ConversationCatalogEntry = { path: "/catalog/restart.jsonl", root: "codex-sessions", name: "restart", project: "selected", title: "Catalog", firstPrompt: "", engine: "codex", kind: "session", fmt: "codex", size: 100, mtime: 1 };
let reads = 0;
try {
  if (pages) {
    const catalog = Array.from({ length: 72 }, (_, n) => ({ ...entry, path: `${entry.path}-${n}`, mtime: 100 - n }));
    const readText = async () => ({ title: "Title", firstPrompt: "orchard ".repeat(15_000) });
    if (mode === "pages-seed") await store.prepare(catalog, { readText });
    const tail = catalog.slice(-24).map(row => mode === "pages-changed" ? { ...row, size: 200, mtime: 120 } : row);
    const { matches, examined } = await store.searchWithin(tail, "orchard", 6000, { readText });
    await store.prepare(catalog, { readText });
    const db = new Database(filename, { readonly: true });
    try {
      const retained = db.query<{ rows: number }, []>("SELECT rows FROM meta").get()!.rows;
      console.log(JSON.stringify({ retained, matches: matches.length, examined }));
    } finally { db.close(); }
  } else {
    const catalog = capped ? [1, 2, 3].map(n => ({ ...entry, path: `${entry.path}-${n}` })) : [entry];
    if (mode.endsWith("seed")) await store.search(catalog, "orchard", { readText: async () => { reads++; return { title: "Title", firstPrompt: "Orchard" }; } });
    if (mode.endsWith("prepare")) await store.prepare(catalog, { readText: async () => { reads++; return { title: "Title", firstPrompt: "Orchard" }; } });
    const matches = await store.search(capped ? catalog.slice(0, 2) : catalog, "orchard", { readText: async () => { throw new Error("restart reopened a retained transcript"); } });
    const db = new Database(filename, { readonly: true });
    try {
      const retained = db.query<{ rows: number }, []>("SELECT rows FROM meta").get()!.rows;
      console.log(JSON.stringify({ reads, matches: matches.length, retained }));
    } finally { db.close(); }
  }
} finally { store.close(); }
