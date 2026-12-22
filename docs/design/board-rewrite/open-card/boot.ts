/*
 * The real board's data for the opened-card scenes: the bar and the sidebar
 * count the agents the drawn cards show at work. Runs before the kanban
 * evidence fixture, which assigns its own `fetch`; the setter wraps whatever it
 * assigns. Every answer stays inside the page.
 */

import { text } from "../prototype/say";

export const PROJECT = "atlas";

const ORCHESTRATOR = "/repo/orchestrator.jsonl";
const WORKER = "/repo/search-ver-2.jsonl";
/* Two on each of the three drawn tasks, and the two on the tasks under them. */
const AT_WORK = 8;

localStorage.setItem("llv:kanban-seat:v2", JSON.stringify({ height: null, heightV: 2, collapsed: { [PROJECT]: true }, placement: "top", width: null }));

type Row = Record<string, unknown> & { path: string };

const reduce = (body: { files: Row[] }) => ({
  ...body,
  files: body.files.flatMap((file) => {
    if (file.path === ORCHESTRATOR) return [{ ...file, plan: { current: text("Стежить за оплатою частинами", "Watching the instalment payments") } }];
    if (file.path !== WORKER) return [];
    return Array.from({ length: AT_WORK }, (_, index) => ({ ...file, path: `/repo/open-card-${index}.jsonl`, name: `open-card-${index}.jsonl`, conversationId: `conversation_open-card-${index}` }));
  }),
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
