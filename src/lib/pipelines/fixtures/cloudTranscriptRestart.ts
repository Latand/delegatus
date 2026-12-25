/* One Viewer process as far as a cloud conversation goes: the real route, reader,
 * store and collector on a private state directory. Only the provider's address
 * and Codex's native sign-in are replaced. The parent kills it and starts another. */
export {};
if (process.env.LLV_CLOUD_TRANSCRIPT_PROBE !== "1") throw new Error("test probe only");
const provider = process.env.LLV_CLOUD_TRANSCRIPT_PROVIDER!;
const network = globalThis.fetch;
globalThis.fetch = ((target: string | URL | Request, init?: RequestInit) => {
  const url = new URL(target instanceof Request ? target.url : target);
  if (url.origin !== "https://api.anthropic.com") throw new Error("unexpected destination");
  return network(`${provider}${url.pathname}${url.search}`, init);
}) as typeof fetch;

const fs = await import("node:fs/promises");
const path = await import("node:path");
const { default: WebSocket } = await import("ws");
const { NextRequest } = await import("next/server");
const { hostedCloudDependencies } = await import("../cloudHostedClient");
Object.assign(hostedCloudDependencies, {
  socket: () => new WebSocket(`${provider.replace("http", "ws")}/socket`),
  // With `native-silent` beside the sign-in, native auth waits for a network that never answers.
  authenticate: async (account: { home: string }, signal: AbortSignal) => await fs.stat(path.join(account.home, "native-silent")).catch(() => null)
    ? await new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("Codex Cloud native authentication stopped")), { once: true }); })
    : JSON.parse(await fs.readFile(path.join(account.home, "auth.json"), "utf8")) as unknown,
});
const { savePipelines, findPipelineRecord, loadPipelinesForList } = await import("../store");
const route = await import("@/app/api/pipelines/[id]/transcript/route");

const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, async fetch(request) {
  const url = new URL(request.url), id = /^\/api\/pipelines\/([^/]+)\/transcript$/.exec(url.pathname)?.[1];
  if (id) return route.GET(new NextRequest(`http://localhost${url.pathname}${url.search}`, { signal: request.signal }), { params: Promise.resolve({ id }) });
  if (url.pathname === "/lanes") {
    try { savePipelines(await request.json() as never); return Response.json({}); }
    catch (error) { return Response.json({ error: String(error) }, { status: 500 }); }
  }
  if (url.pathname === "/accounts") {
    // The registries as an operator's change of the project's pool, or a removed account, leaves them.
    const { seedAccountSource } = await import("@/lib/accounts/accountsStoreFixture"), { BINDINGS_SOURCE, CLAUDE_ACCOUNTS_SOURCE, CODEX_ACCOUNTS_SOURCE } = await import("@/lib/accounts/accountsStore");
    const { pool, removed, removedCodex } = await request.json() as { pool?: unknown; removed?: unknown; removedCodex?: unknown };
    if (pool) seedAccountSource(BINDINGS_SOURCE, pool as never);
    if (removed) seedAccountSource(CLAUDE_ACCOUNTS_SOURCE, removed as never);
    if (removedCodex) seedAccountSource(CODEX_ACCOUNTS_SOURCE, removedCodex as never);
    return Response.json({});
  }
  if (url.pathname === "/lane") return Response.json(findPipelineRecord(url.searchParams.get("id")!));
  if (url.pathname === "/collect") {
    // The controller calls the same function on every cycle; only its waits are shorter here.
    const { scheduleCloudTranscriptCollection, cloudTranscriptCollectionSettled } = await import("../cloudTranscriptCollector");
    scheduleCloudTranscriptCollection({ loadPipelines: loadPipelinesForList, spacingMs: Number(url.searchParams.get("spacing") ?? 0) });
    if (!url.searchParams.has("detached")) await cloudTranscriptCollectionSettled();
    return Response.json({});
  }
  return new Response(null, { status: 404 });
} });
process.stdout.write(`${JSON.stringify({ port: server.port })}\n`);
