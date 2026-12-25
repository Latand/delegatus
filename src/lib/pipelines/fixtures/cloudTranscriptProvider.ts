import type { ServerWebSocket } from "bun";

type Row = Record<string, unknown>;

/** A Claude session's events and a Codex thread's items on one owned loopback
 * port that can be stopped and started again, as a lost connection is. */
export function transcriptProvider() {
  const events: Row[] = [], turns: { id: string; status: string; items: Row[] }[] = [];
  let port = 0, answer: ((path: string) => Response | null) | null = null;
  const counts = { events: 0, connections: 0, items: 0 };
  const frame = (socket: ServerWebSocket<unknown>, raw: string) => {
    const { id, method, params = {} } = JSON.parse(raw) as { id?: number; method: string; params?: Row };
    if (id === undefined) return;
    const thread = { id: THREAD, ephemeral: false, environments: [{ environmentId: "ccarenv_fixture", environmentConfigId: "asenvcfg_fixture", cwd: "/workspace/project" }] };
    const list = () => {
      counts.items++;
      const all = [...turns.find(turn => turn.id === params.turnId)?.items ?? []].reverse(), from = params.cursor == null ? 0 : all.findIndex(item => item.id === params.cursor) + 1, limit = Number(params.limit);
      // As with events, a cursor names the item it continues from: items listed later do not move it.
      return { data: all.slice(from, from + limit).map(item => ({ turnId: params.turnId, startedAtMs: 1_760_000_000_000, completedAtMs: 1_760_000_001_000, item })), nextCursor: from + limit < all.length ? all[from + limit - 1]!.id : null };
    };
    const result = method === "thread/read" ? { model: MODEL, thread } : method === "thread/items/list" ? list()
      : method === "thread/turns/list" ? { data: [...turns].reverse().map(({ id: turn, status }) => ({ id: turn, model: MODEL, status })), nextCursor: null } : {};
    socket.send(JSON.stringify({ id, result }));
  };
  const start = () => Bun.serve({
    hostname: "127.0.0.1", port,
    fetch(request, server) {
      const url = new URL(request.url), refused = answer?.(url.pathname);
      if (refused) { counts.events++; return refused; }
      if (url.pathname === "/socket") { counts.connections++; return server.upgrade(request) ? undefined : new Response(null, { status: 400 }); }
      counts.events++;
      const limit = Number(url.searchParams.get("limit")), cursor = url.searchParams.get("cursor"), ascending = url.searchParams.get("sort_order") === "asc";
      // A cursor names the event it continues from, so events that arrive later do not move it.
      const ordered = ascending ? events : [...events].reverse(), from = cursor === null ? 0 : ordered.findIndex(event => event.sequence_num === cursor) + 1;
      const data = ordered.slice(from, from + limit);
      return Response.json({ data, next_cursor: from + limit < ordered.length ? data.at(-1)!.sequence_num : null });
    },
    websocket: { message: (socket, raw) => frame(socket, String(raw)) },
  });
  let server: ReturnType<typeof start> | null = start();
  port = server.port!;
  return {
    origin: `http://127.0.0.1:${port}`, events, turns, counts,
    says(words: string, over: Row = {}) { events.push({ sequence_num: String(events.length + 1), created_at: new Date(1_760_000_000_000 + events.length * 1_000).toISOString(), payload: { type: "assistant", message: { content: [{ type: "text", text: words }] } }, ...over }); },
    /** Null answers normally; anything else stands in for the reply to every request. */
    answers(next: typeof answer) { answer = next; },
    async stop() { await server?.stop(true); server = null; },
    async resume() { for (let tries = 0; !server; tries++) try { server = start(); } catch (error) { if (tries > 50) throw error; await Bun.sleep(50); } },
    reset() { Object.assign(counts, { events: 0, connections: 0, items: 0 }); },
  };
}
export const MODEL = "gpt-6.1-sol";
export const THREAD = "00000000-0000-0000-0000-000000000000";
