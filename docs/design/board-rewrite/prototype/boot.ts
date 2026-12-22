/*
 * The real board's data, reduced so its bar and sidebar say what the drawn
 * columns say: two agents working, and the orchestrator that is
 * fixing a third lane.
 * Runs before the kanban evidence fixture, which assigns its own `fetch`; the
 * setter below wraps whatever it assigns. Every answer stays inside the page.
 */

import { text } from "./say";

export const PROJECT = "atlas";

const ORCHESTRATOR = "/repo/orchestrator.jsonl";
const WORKING = ["/repo/search-ver-2.jsonl", "/repo/upload-ui.jsonl"];

/* The Orchestrator row on top is folded, so the columns have the height. */
localStorage.setItem("llv:kanban-seat:v2", JSON.stringify({ height: null, heightV: 2, collapsed: { [PROJECT]: true }, placement: "top", width: null }));

type Row = Record<string, unknown> & { path: string };

const reduce = (body: { files: Row[] }) => ({
  ...body,
  files: body.files
    .filter((file) => file.path === ORCHESTRATOR || WORKING.includes(file.path))
    /* The Orchestrator row's own line, in the page's language and about these tasks. */
    .map((file) => (file.path === ORCHESTRATOR ? { ...file, plan: { current: text("Стежить за оплатою рахунків", "Watching the invoice payments") } } : file)),
  tasks: [], pipelines: [], flows: [],
});

let inner: typeof fetch = window.fetch.bind(window);
const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
  const answer = await inner(input, init);
  if (url.pathname === "/api/tasks" && (init?.method ?? "GET") === "GET") return Response.json({ tasks: [] });
  if (url.pathname !== "/api/files" || url.searchParams.get("view") === "storage-health") return answer;
  return Response.json(reduce(await answer.json() as { files: Row[] }));
}) as typeof fetch;
Object.defineProperty(window, "fetch", { configurable: true, get: () => wrapped, set: (next: typeof fetch) => { inner = next.bind(window); } });
