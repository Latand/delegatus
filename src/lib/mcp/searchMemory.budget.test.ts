import { afterAll, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { shortId } from "@/lib/shortIds";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "memory-mcp-budget-"));
const previousState = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(sandbox, "state");

const [{ viewerMcpBindings }, { createMcpToolService, MemoryMcpReceiptStore }, { memoryIndex }, { GET, POST }] = await Promise.all([
  import("./bindings"), import("./server"), import("@/lib/memory/service"), import("@/app/api/search/memory/route"),
]);
const index = memoryIndex();
const sourceRoot = path.join(sandbox, "skills");
fs.mkdirSync(sourceRoot, { recursive: true });
const sources = Array.from({ length: 20 }, (_, n) => {
  const sourcePath = path.join(sourceRoot, `widget-${n}`, "SKILL.md");
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.writeFileSync(sourcePath, `---\nname: widget-${n}\ndescription: ${"\u0001".repeat(400)}\n---\nwidget body ${n}\n`);
  return { path: sourcePath, sourceKind: "skill" as const, engine: "shared" as const };
});
await index.refresh(sources);

// A memory open with the headers the MCP control client puts on the wire. The
// route's write fence refuses a request whose Host it cannot admit.
const memoryOpenRequest = (body: unknown) => new Request("http://localhost/api/search/memory", {
  method: "POST", headers: { host: "localhost", origin: "http://localhost", "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify(body),
});

const control = {
  get: async (pathname: string) => {
    const response = await GET(new Request(`http://viewer${pathname}`));
    return response.json();
  },
  post: async (_pathname: string, body: unknown) => {
    const response = await POST(memoryOpenRequest(body));
    return response.json();
  },
};
const service = createMcpToolService(viewerMcpBindings(undefined, control), new MemoryMcpReceiptStore());

afterAll(() => {
  index.close();
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

test("search_memory keeps the complete MCP envelope within 16,000 bytes for escaped content and bounded keys", async () => {
  for (const clientRequestId of ["ordinary-key", "\u0002".repeat(256)]) {
    const result = await service.callTool("search_memory", { clientRequestId, query: "widget", limit: 20 });
    expect(result.ok).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16_000);
  }
});

test("search_memory open stays bounded, and rejects an overlong caller key", async () => {
  const id = (await index.search({ query: "widget" })).items[0]!.id;
  for (const clientRequestId of ["open-key", `o${"\u0002".repeat(255)}`]) {
    const result = await service.callTool("search_memory", { clientRequestId, id });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result).toMatchObject({ item: { id: shortId(id) } });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16_000);
  }
  const rejected = await service.callTool("search_memory", { clientRequestId: "r".repeat(20_000), query: "widget" });
  expect(rejected.ok).toBe(false);
});

test("search_memory budgets clamped limit metadata when opening an escaped topic", async () => {
  const directory = path.join(sandbox, ...Array.from({ length: 5 }, () => "d".repeat(200)));
  fs.mkdirSync(directory, { recursive: true });
  const sourcePath = path.join(directory, "escaped.md");
  fs.writeFileSync(sourcePath, `---\nname: Widget${"\u0001".repeat(154)}\ndescription: Widget${"\u0001".repeat(394)}\ntype: feedback\n---\nWidget${"\u0001".repeat(2042)}\n`);
  await index.refresh([{ path: sourcePath, sourceKind: "claude_memory", engine: "claude", project: "project-a" }]);
  const id = (await index.search({ query: "widget", kind: "preference" })).items[0]!.id;
  for (const limit of [999, "20", 0]) {
    const result = await service.callTool("search_memory", { clientRequestId: `clamped-open-${limit}`, id, limit });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("search_memory open must succeed");
    expect(result).toMatchObject({ item: { id: shortId(id) } });
    expect(result.clamped).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16_000);
  }
});

test("discovery and indexing refuse a hit whose source metadata alone exceeds the POST budget", async () => {
  const { discoverMemorySources } = await import("@/lib/memory/sources");
  const longRoot = path.join(sandbox, ...Array.from({ length: 12 }, () => "\u0001".repeat(240)));
  const sourcePath = path.join(longRoot, "SKILL.md");
  fs.mkdirSync(longRoot, { recursive: true });
  fs.writeFileSync(sourcePath, "---\nname: widget pointer\ndescription: Widget pointer\n---\nWidget metadata fixture.\n");
  const inventory = await discoverMemorySources({ claudeHomes: [], codexHome: path.join(sandbox, "codex"), skillRoots: [longRoot] });
  expect(inventory.sources.some(source => source.path === sourcePath), JSON.stringify({ count: inventory.sources.length, complete: inventory.complete })).toBe(true);
  await index.refresh(inventory.sources);
  const id = "m_" + crypto.createHash("sha256").update(`shared\0${sourcePath}\0skill`).digest("hex").slice(0, 24);
  const response = await POST(memoryOpenRequest({ id, requestId: "metadata-overflow" }));
  expect(response.status).toBe(404);
  expect(Buffer.byteLength(await response.text())).toBeLessThanOrEqual(16_000);
  expect(index.offers(id)).toEqual([]);
});


test("live role-rule search and open share the complete escaped-response budget", async () => {
  const { roleMemoryCollection } = await import("@/lib/memory/roleStore");
  const store = roleMemoryCollection(true)!;
  const scope = "role:project-budget:builder";
  const ids = Array.from({ length: 20 }, (_, n) => `r_9${String(n).padStart(15, "0")}`);
  const at = "2026-10-19T00:00:00.000Z";
  try {
    store.boundedPatch(30, tx => {
      tx.put({ kind: "scope", scope, revision: 1, active: ids, history: [] });
      for (const id of ids) tx.put({ kind: "rule", id, scope, rule: `Check rolebudget receipts ${"\u0001".repeat(270)}`, why: "An escaped fixture exceeded the response budget.", state: "active", hints: [], source: { project: "project-budget", pipelineId: "seed", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_seed" }, createdAt: at, changedAt: at });
    });
    const result = await service.callTool("search_memory", { clientRequestId: `r${"\u0002".repeat(255)}`, query: "rolebudget", limit: 999 });
    expect(result).toMatchObject({ ok: true, truncated: true });
    if (!result.ok) throw Error("role search failed");
    expect((result.items as unknown[]).length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16000);
    for (const id of [ids[0], ids[0].toUpperCase()]) {
      const response = await POST(memoryOpenRequest({ id, requestId: "role-budget-open", maxBytes: 512 }));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(512);
      expect(JSON.parse(text)).toMatchObject({ item: { id: ids[0], truncated: true } });
    }
    expect(index.offers(ids[0])).toHaveLength(1);
    expect(index.offers(ids[0].toUpperCase())).toEqual([]);
  } finally {
    store.boundedPatch(30, tx => { tx.delete(`s:${scope}`); for (const id of ids) tx.delete(`r:${id}`); });
  }
});
